//! Who uses Astra, how much and for what: `GET /v1/admin/usage`, the numbers behind the web app's Usage screen.
//!
//! Only the people named in `ASTRA_ADMINS` (person ids) may read it, with a session from signing in: the shorter
//! one a cloud sandbox holds is refused, since agents run beside it. Without the setting nobody can.
//!
//! Everything is counted from what the database already holds, in one read-only transaction: accounts, plans, the
//! op log and the credit ledger. The queries take kinds, ids, dates and enums out of an op, never the text in it
//! (goals, messages, notes, code, repository names). [`report`] turns the rows into the answer and is free of the
//! database, so its rules are tested on their own.
//!
//! What it cannot see: work done without signing in, and work by people whose workspace does not sync. Ops are
//! dated by when they reached the relay, so work done offline counts on the day it synced. Days are UTC.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use axum::Json;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Datelike, Days, NaiveDate, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::AppState;
use crate::auth::{SESSION_DAYS, bearer_claims};
use crate::billing::{Subscription, level_str, subscription_from_row};

/// The range answered when none is asked for, in days.
pub const DEFAULT_DAYS: u32 = 30;
/// The longest range, in days.
pub const MAX_DAYS: u32 = 90;
/// Weekly cohorts in the retention table.
const COHORTS: u64 = 8;
/// People listed one by one; the totals count everyone.
const MAX_PEOPLE: usize = 200;

/// True when `person` may read usage: named in `ASTRA_ADMINS`.
pub fn is_admin(state: &AppState, person: &str) -> bool {
    state.config.admins.iter().any(|a| a == person)
}

fn error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({"error": code}))).into_response()
}

#[derive(Debug, Deserialize)]
pub struct UsageQuery {
    pub days: Option<u32>,
}

/// `GET /v1/admin/usage?days=30`.
pub async fn usage(
    State(state): State<AppState>,
    Query(query): Query<UsageQuery>,
    headers: HeaderMap,
) -> Response {
    let Some(claims) = bearer_claims(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let signed_in = claims.exp - claims.iat >= SESSION_DAYS * 86_400;
    if !signed_in || !is_admin(&state, &claims.sub) {
        return error(StatusCode::FORBIDDEN, "forbidden");
    }
    let Some(pool) = &state.db else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "noDatabase");
    };
    let days = query.days.unwrap_or(DEFAULT_DAYS).clamp(1, MAX_DAYS);
    match read(pool).await {
        Ok(rows) => (
            [(header::CACHE_CONTROL, "no-store")],
            Json(report(&rows, Utc::now(), days)),
        )
            .into_response(),
        Err(e) => {
            tracing::error!(error = %e, "could not read usage");
            error(StatusCode::INTERNAL_SERVER_ERROR, "internal")
        }
    }
}

// ------------------------------------------------------------------------------------------------- rows

/// An account.
#[derive(Debug, Clone, Default)]
pub struct PersonRow {
    pub id: String,
    pub name: String,
    pub joined: DateTime<Utc>,
}

/// What one person did on one day: `action` is `<op type>:<command or entity kind>`, e.g. `command:approve`.
#[derive(Debug, Clone)]
pub struct ActionRow {
    pub person: String,
    pub day: NaiveDate,
    pub action: String,
    pub count: i64,
}

/// A mission somebody started or a merge somebody approved, dated by the first op that named it.
#[derive(Debug, Clone)]
pub struct WorkRow {
    pub kind: Work,
    /// The mission's owner, or who approved the merge.
    pub person: String,
    pub day: NaiveDate,
    /// The mission's topology, once it has one.
    pub topology: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Work {
    Mission,
    Merge,
}

/// Astra credit one person spent on one model in one day.
#[derive(Debug, Clone)]
pub struct CreditRow {
    pub person: String,
    pub day: NaiveDate,
    pub model: String,
    pub requests: i64,
    pub tokens: i64,
    pub cost_micros: i64,
}

/// Everything [`report`] counts.
#[derive(Debug, Clone, Default)]
pub struct Rows {
    pub people: Vec<PersonRow>,
    pub subscriptions: Vec<Subscription>,
    pub actions: Vec<ActionRow>,
    pub work: Vec<WorkRow>,
    pub credit: Vec<CreditRow>,
}

/// Ops a person wrote, by day and kind. A `plan`, `person`, `membership`, `node` or `agent` is written for them
/// (at sign-in, by the relay, on connecting an agent), so it is not something they did.
const ACTIONS_SQL: &str = "
    SELECT person, day, action, COUNT(*) FROM (
        SELECT o.actor AS person, (o.created_at AT TIME ZONE 'UTC')::date AS day,
               CASE WHEN o.body->>'type' = 'command' THEN 'command:' || (o.body->'command'->>'type')
                    ELSE (o.body->>'type') || ':' || COALESCE(o.body->'entity'->>'kind', o.body->>'entityKind')
               END AS action
        FROM ops o JOIN people p ON p.id = o.actor
        WHERE o.body->>'type' IN ('command', 'put', 'patch', 'delete')
          AND COALESCE(o.body->'entity'->>'kind', o.body->>'entityKind', '')
              NOT IN ('plan', 'person', 'membership', 'node', 'agent')
          AND COALESCE(o.body->'entity'->'author'->>'type', 'person') = 'person'
    ) did
    GROUP BY person, day, action";

/// Missions and merges, once each however often they were written. A topology is decided after the mission is
/// put, so the last op that set one wins.
const WORK_SQL: &str = "
    WITH work AS (
        SELECT workspace_id, body->'entity'->>'kind' AS kind, body->'entity'->>'id' AS id,
               (MIN(created_at) AT TIME ZONE 'UTC')::date AS day,
               (ARRAY_AGG(COALESCE(body->'entity'->>'ownerId', body->'entity'->>'approvedBy') ORDER BY seq))[1]
                   AS person
        FROM ops
        WHERE body->>'type' = 'put' AND body->'entity'->>'kind' IN ('mission', 'merge')
        GROUP BY 1, 2, 3
    ), topologies AS (
        SELECT DISTINCT ON (workspace_id, id) workspace_id, id, topology FROM (
            SELECT workspace_id, seq,
                   COALESCE(body->'entity'->>'id', body->>'id') AS id,
                   COALESCE(body->'entity'->>'topology', body->'fields'->>'topology') AS topology
            FROM ops
            WHERE (body->>'type' = 'put' AND body->'entity'->>'kind' = 'mission')
               OR (body->>'type' = 'patch' AND body->>'entityKind' = 'mission')
        ) t
        WHERE topology IS NOT NULL
        ORDER BY workspace_id, id, seq DESC
    )
    SELECT w.kind, w.person, w.day, t.topology
    FROM work w
    JOIN people p ON p.id = w.person
    LEFT JOIN topologies t ON w.kind = 'mission' AND t.workspace_id = w.workspace_id AND t.id = w.id";

const CREDIT_SQL: &str = "
    SELECT c.person_id, (c.created_at AT TIME ZONE 'UTC')::date, c.model, COUNT(*),
           SUM(c.input_tokens + c.output_tokens + c.cache_read_tokens + c.cache_write_tokens)::BIGINT,
           SUM(c.cost_micros)::BIGINT
    FROM credit_usage c JOIN people p ON p.id = c.person_id
    GROUP BY 1, 2, 3";

/// Reads the rows in one transaction that can write nothing and gives up after ten seconds a query, so a
/// growing op log slows this screen down and never the relay.
async fn read(pool: &sqlx::PgPool) -> Result<Rows, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SET LOCAL statement_timeout = '10s'")
        .execute(&mut *tx)
        .await?;
    let people = sqlx::query_as::<_, (String, String, DateTime<Utc>)>(
        "SELECT id, name, created_at FROM people",
    )
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .map(|(id, name, joined)| PersonRow { id, name, joined })
    .collect();
    let subscriptions = sqlx::query_as(
        "SELECT person_id, customer_id, subscription_id, tier, renews_at, cancel_at_period_end,
                level, trial_ends_at, event_at
         FROM subscriptions",
    )
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .map(subscription_from_row)
    .collect();
    let actions = sqlx::query_as::<_, (String, NaiveDate, String, i64)>(ACTIONS_SQL)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|(person, day, action, count)| ActionRow {
            person,
            day,
            action,
            count,
        })
        .collect();
    let work = sqlx::query_as::<_, (String, String, NaiveDate, Option<String>)>(WORK_SQL)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|(kind, person, day, topology)| WorkRow {
            kind: if kind == "merge" {
                Work::Merge
            } else {
                Work::Mission
            },
            person,
            day,
            topology,
        })
        .collect();
    let credit = sqlx::query_as::<_, (String, NaiveDate, String, i64, i64, i64)>(CREDIT_SQL)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(
            |(person, day, model, requests, tokens, cost_micros)| CreditRow {
                person,
                day,
                model,
                requests,
                tokens,
                cost_micros,
            },
        )
        .collect();
    tx.rollback().await?;
    Ok(Rows {
        people,
        subscriptions,
        actions,
        work,
        credit,
    })
}

// ----------------------------------------------------------------------------------------------- report

/// The numbers of one stretch of days.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    pub new_people: i64,
    pub active_people: i64,
    pub missions: i64,
    pub merges: i64,
    pub messages: i64,
    pub credit_micros: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Day {
    pub day: NaiveDate,
    #[serde(flatten)]
    pub totals: Totals,
}

/// How far the people who joined in the range got. Each step counts only people who took the one before.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Funnel {
    pub joined: i64,
    pub active: i64,
    pub started_mission: i64,
    pub merged: i64,
}

/// People who joined in one week (from its Monday), and how many of them were active that week and each after.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cohort {
    pub week: NaiveDate,
    pub people: i64,
    /// Index 0 is the week they joined; the last one is this week, which is not over.
    pub active: Vec<i64>,
}

/// Something counted, and how many people it was.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tally {
    pub name: String,
    pub count: i64,
    pub people: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUse {
    pub model: String,
    pub requests: i64,
    pub tokens: i64,
    pub cost_micros: i64,
    pub people: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonUse {
    pub id: String,
    pub name: String,
    pub joined_at: String,
    /// `free`, `trial`, `sync`, `pro` or `max`.
    pub plan: &'static str,
    /// The last day they did anything, in or before the range.
    pub last_active: Option<NaiveDate>,
    /// The rest is within the range.
    pub active_days: i64,
    pub missions: i64,
    pub merges: i64,
    pub messages: i64,
    pub credit_micros: i64,
}

/// The answer of `GET /v1/admin/usage`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub generated_at: String,
    pub days: u32,
    /// Accounts, ever.
    pub people: i64,
    /// Active today, in the last 7 days and in the last 30, whatever the range.
    pub active_day: i64,
    pub active_week: i64,
    pub active_month: i64,
    /// The range, and the same number of days before it.
    pub now: Totals,
    pub before: Totals,
    pub daily: Vec<Day>,
    pub funnel: Funnel,
    pub cohorts: Vec<Cohort>,
    /// How everyone's plan stands now.
    pub plans: Vec<Tally>,
    /// What people did in the range, most people first.
    pub actions: Vec<Tally>,
    /// The missions of the range by topology, the most missions first; `undecided` where none was set.
    pub topologies: Vec<Tally>,
    pub models: Vec<ModelUse>,
    /// The most recently active first, at most 200.
    pub list: Vec<PersonUse>,
}

fn monday(day: NaiveDate) -> NaiveDate {
    day - Days::new(u64::from(day.weekday().num_days_from_monday()))
}

fn len<T>(set: &HashSet<T>) -> i64 {
    i64::try_from(set.len()).unwrap_or(i64::MAX)
}

/// Counts by name: how often, and by whom.
#[derive(Default)]
struct Tallies<'a>(BTreeMap<&'a str, (i64, HashSet<&'a str>)>);

impl<'a> Tallies<'a> {
    fn add(&mut self, name: &'a str, person: &'a str, count: i64) {
        let t = self.0.entry(name).or_default();
        t.0 += count;
        t.1.insert(person);
    }

    /// The most people first, then the most often, then by name.
    fn ranked(self) -> Vec<Tally> {
        let mut all: Vec<Tally> = self
            .0
            .into_iter()
            .map(|(name, (count, people))| Tally {
                name: name.into(),
                count,
                people: len(&people),
            })
            .collect();
        all.sort_by_key(|t| std::cmp::Reverse((t.people, t.count)));
        all
    }
}

const MESSAGE: &str = "put:message";

/// The usage of the `days` UTC days that end with `now`'s.
pub fn report(rows: &Rows, now: DateTime<Utc>, days: u32) -> Report {
    let days = days.max(1);
    let today = now.date_naive();
    let from = today - Days::new(u64::from(days - 1));
    let before = from - Days::new(u64::from(days));
    let within = |day: NaiveDate| (from..=today).contains(&day);

    // Every day each person did something: an op they wrote, a mission or merge of theirs, or credit spent.
    let mut active: HashMap<&str, BTreeSet<NaiveDate>> = HashMap::new();
    let did = rows.actions.iter().map(|a| (a.person.as_str(), a.day));
    let made = rows.work.iter().map(|w| (w.person.as_str(), w.day));
    let spent = rows.credit.iter().map(|c| (c.person.as_str(), c.day));
    for (person, day) in did.chain(made).chain(spent) {
        active.entry(person).or_default().insert(day);
    }
    let active_between = |a: NaiveDate, b: NaiveDate| {
        i64::try_from(
            active
                .values()
                .filter(|d| d.range(a..=b).next().is_some())
                .count(),
        )
        .unwrap_or(i64::MAX)
    };

    let totals = |a: NaiveDate, b: NaiveDate| {
        let on = |day: NaiveDate| (a..=b).contains(&day);
        let work = |kind: Work| {
            rows.work
                .iter()
                .filter(|w| w.kind == kind && on(w.day))
                .count()
        };
        let count = |n: usize| i64::try_from(n).unwrap_or(i64::MAX);
        Totals {
            new_people: count(
                rows.people
                    .iter()
                    .filter(|p| on(p.joined.date_naive()))
                    .count(),
            ),
            active_people: active_between(a, b),
            missions: count(work(Work::Mission)),
            merges: count(work(Work::Merge)),
            messages: rows
                .actions
                .iter()
                .filter(|x| x.action == MESSAGE && on(x.day))
                .map(|x| x.count)
                .sum(),
            credit_micros: rows
                .credit
                .iter()
                .filter(|c| on(c.day))
                .map(|c| c.cost_micros)
                .sum(),
        }
    };

    let mut missions_by: HashMap<&str, Vec<NaiveDate>> = HashMap::new();
    let mut merges_by: HashMap<&str, Vec<NaiveDate>> = HashMap::new();
    let mut topologies = Tallies::default();
    for w in &rows.work {
        match w.kind {
            Work::Mission => {
                missions_by.entry(&w.person).or_default().push(w.day);
                if within(w.day) {
                    let shape = w.topology.as_deref().unwrap_or("undecided");
                    topologies.add(shape, &w.person, 1);
                }
            }
            Work::Merge => merges_by.entry(&w.person).or_default().push(w.day),
        }
    }

    let mut actions = Tallies::default();
    let mut messages_by: HashMap<&str, i64> = HashMap::new();
    for a in rows.actions.iter().filter(|a| within(a.day)) {
        actions.add(&a.action, &a.person, a.count);
        if a.action == MESSAGE {
            *messages_by.entry(&a.person).or_default() += a.count;
        }
    }

    let mut credit_by: HashMap<&str, i64> = HashMap::new();
    let mut models: BTreeMap<&str, (ModelUse, HashSet<&str>)> = BTreeMap::new();
    for c in rows.credit.iter().filter(|c| within(c.day)) {
        *credit_by.entry(&c.person).or_default() += c.cost_micros;
        let (m, people) = models.entry(&c.model).or_insert_with(|| {
            let none = ModelUse {
                model: c.model.clone(),
                requests: 0,
                tokens: 0,
                cost_micros: 0,
                people: 0,
            };
            (none, HashSet::new())
        });
        m.requests += c.requests;
        m.tokens += c.tokens;
        m.cost_micros += c.cost_micros;
        people.insert(&c.person);
    }
    let mut models: Vec<ModelUse> = models
        .into_values()
        .map(|(m, people)| ModelUse {
            people: len(&people),
            ..m
        })
        .collect();
    models.sort_by_key(|m| std::cmp::Reverse(m.cost_micros));

    let subscriptions: HashMap<&str, &Subscription> = rows
        .subscriptions
        .iter()
        .map(|s| (s.person_id.as_str(), s))
        .collect();
    let plan_of = |person: &str| {
        subscriptions
            .get(person)
            .and_then(|s| s.membership(now.timestamp()))
            .map_or(
                "free",
                |m| {
                    if m.trial { "trial" } else { level_str(m.level) }
                },
            )
    };
    let mut plans = Tallies::default();
    for p in &rows.people {
        plans.add(plan_of(&p.id), &p.id, 1);
    }

    let mut funnel = Funnel::default();
    for p in rows.people.iter().filter(|p| within(p.joined.date_naive())) {
        let id = p.id.as_str();
        funnel.joined += 1;
        if !active.contains_key(id) {
            continue;
        }
        funnel.active += 1;
        if !missions_by.contains_key(id) {
            continue;
        }
        funnel.started_mission += 1;
        if merges_by.contains_key(id) {
            funnel.merged += 1;
        }
    }

    let this_week = monday(today);
    let cohorts = (0..COHORTS)
        .rev()
        .map(|ago| {
            let week = this_week - Days::new(7 * ago);
            let joined: Vec<&str> = rows
                .people
                .iter()
                .filter(|p| monday(p.joined.date_naive()) == week)
                .map(|p| p.id.as_str())
                .collect();
            let seen = |start: NaiveDate| {
                let end = start + Days::new(6);
                let back = |id: &&&str| {
                    active
                        .get(**id)
                        .is_some_and(|d| d.range(start..=end).next().is_some())
                };
                i64::try_from(joined.iter().filter(back).count()).unwrap_or(i64::MAX)
            };
            Cohort {
                week,
                people: i64::try_from(joined.len()).unwrap_or(i64::MAX),
                active: (0..=ago).map(|w| seen(week + Days::new(7 * w))).collect(),
            }
        })
        .collect();

    let in_range = |by: &HashMap<&str, Vec<NaiveDate>>, id: &str| {
        let n = by
            .get(id)
            .map_or(0, |d| d.iter().filter(|d| within(**d)).count());
        i64::try_from(n).unwrap_or(i64::MAX)
    };
    let mut people: Vec<&PersonRow> = rows.people.iter().collect();
    people.sort_by_key(|p| {
        let last = active.get(p.id.as_str()).and_then(|d| d.last());
        std::cmp::Reverse((last, p.joined))
    });
    let list = people
        .into_iter()
        .take(MAX_PEOPLE)
        .map(|p| {
            let id = p.id.as_str();
            let seen = active.get(id);
            PersonUse {
                id: p.id.clone(),
                name: p.name.clone(),
                joined_at: p.joined.to_rfc3339_opts(SecondsFormat::Secs, true),
                plan: plan_of(id),
                last_active: seen.and_then(|d| d.last().copied()),
                active_days: seen.map_or(0, |d| {
                    i64::try_from(d.range(from..=today).count()).unwrap_or(i64::MAX)
                }),
                missions: in_range(&missions_by, id),
                merges: in_range(&merges_by, id),
                messages: messages_by.get(id).copied().unwrap_or(0),
                credit_micros: credit_by.get(id).copied().unwrap_or(0),
            }
        })
        .collect();

    Report {
        generated_at: now.to_rfc3339_opts(SecondsFormat::Secs, true),
        days,
        people: i64::try_from(rows.people.len()).unwrap_or(i64::MAX),
        active_day: active_between(today, today),
        active_week: active_between(today - Days::new(6), today),
        active_month: active_between(today - Days::new(29), today),
        now: totals(from, today),
        before: totals(before, from - Days::new(1)),
        daily: from
            .iter_days()
            .take_while(|d| *d <= today)
            .map(|day| Day {
                day,
                totals: totals(day, day),
            })
            .collect(),
        funnel,
        cohorts,
        plans: plans.ranked(),
        actions: actions.ranked(),
        topologies: {
            let mut t = topologies.ranked();
            t.sort_by_key(|t| std::cmp::Reverse(t.count));
            t
        },
        models,
        list,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> DateTime<Utc> {
        format!("{s}T12:00:00Z").parse().expect("time")
    }
    fn day(s: &str) -> NaiveDate {
        s.parse().expect("day")
    }
    fn person(id: &str, joined: &str) -> PersonRow {
        PersonRow {
            id: id.into(),
            name: id.to_uppercase(),
            joined: at(joined),
        }
    }
    fn action(person: &str, on: &str, action: &str, count: i64) -> ActionRow {
        ActionRow {
            person: person.into(),
            day: day(on),
            action: action.into(),
            count,
        }
    }
    fn work(kind: Work, person: &str, on: &str, topology: Option<&str>) -> WorkRow {
        WorkRow {
            kind,
            person: person.into(),
            day: day(on),
            topology: topology.map(Into::into),
        }
    }

    /// Thursday 31 December 2026. `a` joined three weeks ago and merges; `b` joined this week and only wrote;
    /// `c` signed up and did nothing; `d` is an old account that only spends credit.
    fn rows() -> Rows {
        Rows {
            people: vec![
                person("a", "2026-12-09"),
                person("b", "2026-12-29"),
                person("c", "2026-12-30"),
                person("d", "2026-01-05"),
            ],
            subscriptions: vec![
                Subscription::trial("b", at("2026-12-29").timestamp(), 7),
                Subscription::trial("a", at("2026-12-09").timestamp(), 7),
            ],
            actions: vec![
                action("a", "2026-12-09", MESSAGE, 2),
                action("a", "2026-12-22", MESSAGE, 3),
                action("a", "2026-12-31", "command:approve", 5),
                action("b", "2026-12-30", MESSAGE, 1),
            ],
            work: vec![
                work(Work::Mission, "a", "2026-12-09", Some("solo")),
                work(Work::Mission, "a", "2026-12-31", None),
                work(Work::Merge, "a", "2026-12-31", None),
            ],
            credit: vec![CreditRow {
                person: "d".into(),
                day: day("2026-12-23"),
                model: "m".into(),
                requests: 2,
                tokens: 900,
                cost_micros: 1_500,
            }],
        }
    }

    #[test]
    fn counts_the_range_and_the_one_before_it() {
        let r = report(&rows(), at("2026-12-31"), 7);
        assert_eq!((r.people, r.daily.len()), (4, 7));
        assert_eq!(r.daily[0].day, day("2026-12-25"));
        assert_eq!((r.active_day, r.active_week, r.active_month), (1, 2, 3));
        assert_eq!(
            r.now,
            Totals {
                new_people: 2,
                active_people: 2,
                missions: 1,
                merges: 1,
                messages: 1,
                credit_micros: 0
            }
        );
        assert_eq!(
            r.before,
            Totals {
                active_people: 2,
                messages: 3,
                credit_micros: 1_500,
                ..Totals::default()
            }
        );
        let summed: i64 = r.daily.iter().map(|d| d.totals.messages).sum();
        assert_eq!(summed, r.now.messages);
    }

    #[test]
    fn the_funnel_follows_only_people_who_joined_in_the_range() {
        let week = report(&rows(), at("2026-12-31"), 7).funnel;
        assert_eq!(
            (week.joined, week.active, week.started_mission, week.merged),
            (2, 1, 0, 0)
        );
        let month = report(&rows(), at("2026-12-31"), 30).funnel;
        assert_eq!(
            (
                month.joined,
                month.active,
                month.started_mission,
                month.merged
            ),
            (3, 2, 1, 1)
        );
    }

    #[test]
    fn cohorts_are_weeks_from_monday_and_end_with_this_one() {
        let cohorts = report(&rows(), at("2026-12-31"), 30).cohorts;
        assert_eq!(cohorts.len(), 8);
        // `a`: active the week of 7 December, away the next, back in both weeks after.
        let a = &cohorts[4];
        assert_eq!((a.week, a.people), (day("2026-12-07"), 1));
        assert_eq!(a.active, [1, 0, 1, 1]);
        let this = &cohorts[7];
        assert_eq!((this.week, this.people), (day("2026-12-28"), 2));
        assert_eq!(this.active, [1]);
    }

    #[test]
    fn plans_end_with_their_trial() {
        let r = report(&rows(), at("2026-12-31"), 30);
        let plan = |id: &str| r.list.iter().find(|p| p.id == id).expect("listed").plan;
        assert_eq!((plan("a"), plan("b"), plan("c")), ("free", "trial", "free"));
        assert_eq!(r.plans[0].name, "free");
        assert_eq!(r.plans[0].people, 3);
    }

    #[test]
    fn people_are_listed_by_last_activity_and_topologies_by_mission() {
        let r = report(&rows(), at("2026-12-31"), 30);
        let ids: Vec<&str> = r.list.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["a", "b", "d", "c"]);
        let a = &r.list[0];
        assert_eq!((a.active_days, a.missions, a.merges), (3, 2, 1));
        assert_eq!(r.list[3].last_active, None);
        let shapes: Vec<&str> = r.topologies.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(shapes, ["solo", "undecided"]);
        assert_eq!((r.models[0].requests, r.models[0].people), (2, 1));
    }

    #[test]
    fn nobody_yet_is_zeros_not_an_error() {
        let r = report(&Rows::default(), at("2026-12-31"), 90);
        assert_eq!((r.people, r.daily.len()), (0, 90));
        assert_eq!(r.now, Totals::default());
        assert!(r.list.is_empty());
    }
}
