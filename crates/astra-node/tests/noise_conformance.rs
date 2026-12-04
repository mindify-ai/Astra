//! `fixtures/noise-conformance.json`: a whole remote-access session with fixed keys, byte for byte. This test
//! computes it with `snow` and the sync codec; `packages/client/test/noise.test.ts` computes it with the
//! browser's implementation. Both must match the file, so a browser and a computer always agree.
//!
//! Regenerate after a deliberate change with `ASTRA_WRITE_FIXTURES=1 cargo test -p astra-node --test
//! noise_conformance`, then `pnpm format`.

use astra_node::noise::{self, Cipher, PATTERN};
use astra_protocol::{ClientFrame, ServerFrame};
use astra_sync::codec::{self, Format};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const INITIATOR_STATIC: &str = "1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020100";
const INITIATOR_EPHEMERAL: &str =
    "a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf";
const RESPONDER_STATIC: &str = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";
const RESPONDER_EPHEMERAL: &str =
    "4142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f60";
/// A frame longer than one Noise message: byte `i` is `i % 251`.
const LARGE_FRAME: usize = 150_000;

fn path() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/noise-conformance.json")
}

fn handshake(private: &str, ephemeral: &str, initiator: bool) -> snow::HandshakeState {
    let (s, e) = (
        hex::decode(private).expect("hex"),
        hex::decode(ephemeral).expect("hex"),
    );
    let builder = snow::Builder::new(PATTERN.parse().expect("pattern"))
        .local_private_key(&s)
        .expect("static key")
        .fixed_ephemeral_key_for_testing_only(&e);
    if initiator {
        builder.build_initiator().expect("initiator")
    } else {
        builder.build_responder().expect("responder")
    }
}

fn sealed(cipher: &mut Cipher, frame: &[u8]) -> Vec<String> {
    cipher
        .seal(frame)
        .expect("seal")
        .iter()
        .map(hex::encode)
        .collect()
}

fn computed() -> Value {
    let mut i = handshake(INITIATOR_STATIC, INITIATOR_EPHEMERAL, true);
    let mut r = handshake(RESPONDER_STATIC, RESPONDER_EPHEMERAL, false);
    let m1 = noise::hs_write(&mut i).expect("m1");
    noise::hs_read(&mut r, &m1).expect("read m1");
    let m2 = noise::hs_write(&mut r).expect("m2");
    noise::hs_read(&mut i, &m2).expect("read m2");
    let responder_public = i.get_remote_static().expect("rs").to_vec();
    let m3 = noise::hs_write(&mut i).expect("m3");
    noise::hs_read(&mut r, &m3).expect("read m3");
    let initiator_public = r.get_remote_static().expect("is").to_vec();
    let (mut a, mut b) = (Cipher::new(i).expect("a"), Cipher::new(r).expect("b"));

    let hello: Value = json!({
        "t": "hello", "workspaceId": "ws-local-mark", "nodeId": "n-web-1", "cursor": 41, "token": "pair:K7QM2XRD"
    });
    let welcome: Value = json!({"t": "welcome", "cursor": 42});
    let ops: Value = json!({
        "t": "ops",
        "cursor": 43,
        "ops": [{
            "id": "01J0000000000000000000000A",
            "hlc": "0001732180000000:000000:n1",
            "actor": "p-mark",
            "body": {"type": "put", "entity": {"kind": "person", "id": "p-x", "name": "Xu", "initials": "XU"}}
        }]
    });
    let push: Value = json!({"t": "push", "ops": ops["ops"]});
    let resume: Value = json!({"t": "hello", "workspaceId": "ws-local-mark", "nodeId": "n-web-1", "cursor": 0, "token": null});

    let client = |v: &Value| {
        let f: ClientFrame = serde_json::from_value(v.clone()).expect("client frame");
        codec::encode(Format::MsgPack, &f).expect("encode")
    };
    let server = |v: &Value| {
        let f: ServerFrame = serde_json::from_value(v.clone()).expect("server frame");
        codec::encode(Format::MsgPack, &f).expect("encode")
    };

    let mut transport = Vec::new();
    for (from, frame, bytes) in [
        ("initiator", &hello, client(&hello)),
        ("responder", &welcome, server(&welcome)),
        ("responder", &ops, server(&ops)),
        ("initiator", &push, client(&push)),
        ("initiator", &resume, client(&resume)),
    ] {
        let messages = if from == "initiator" {
            sealed(&mut a, &bytes)
        } else {
            sealed(&mut b, &bytes)
        };
        transport.push(json!({
            "from": from, "frame": frame, "msgpack": hex::encode(&bytes), "messages": messages,
        }));
    }
    let large: Vec<u8> = (0..LARGE_FRAME).map(|x| (x % 251) as u8).collect();
    let mut large_messages = Vec::new();
    for (from, cipher) in [("responder", &mut b), ("initiator", &mut a)] {
        let msgs = cipher.seal(&large).expect("seal");
        let mut all = Sha256::new();
        for m in &msgs {
            all.update(m);
        }
        large_messages.push(json!({
            "from": from,
            "length": LARGE_FRAME,
            "messageLengths": msgs.iter().map(Vec::len).collect::<Vec<_>>(),
            "sha256": hex::encode(all.finalize()),
        }));
    }

    json!({
        "description": "A remote-access session with fixed keys: Noise_XX handshake, sync frames as MessagePack, \
    and their sealed messages. Checked by crates/astra-node/tests/noise_conformance.rs (snow) and \
    packages/client/test/noise.test.ts (the browser's implementation). Large frames hold byte i = i % 251.",
        "pattern": PATTERN,
        "initiator": {
            "static": INITIATOR_STATIC,
            "ephemeral": INITIATOR_EPHEMERAL,
            "public": hex::encode(&initiator_public),
            "fingerprint": noise::fingerprint(&initiator_public),
        },
        "responder": {
            "static": RESPONDER_STATIC,
            "ephemeral": RESPONDER_EPHEMERAL,
            "public": hex::encode(&responder_public),
            "fingerprint": noise::fingerprint(&responder_public),
        },
        "handshake": [hex::encode(&m1), hex::encode(&m2), hex::encode(&m3)],
        "transport": transport,
        "large": large_messages,
    })
}

#[test]
fn the_fixture_is_what_snow_and_the_codec_produce() {
    let now = computed();
    if std::env::var_os("ASTRA_WRITE_FIXTURES").is_some() {
        let text = serde_json::to_string_pretty(&now).expect("json");
        std::fs::write(path(), format!("{text}\n")).expect("write fixture");
    }
    let file: Value = serde_json::from_str(
        &std::fs::read_to_string(path()).expect("fixtures/noise-conformance.json"),
    )
    .expect("json");
    assert_eq!(file, now);
}

/// The other direction: the responder opens what the fixture says the initiator sent, and decodes it.
#[test]
fn the_computer_reads_the_fixtures_messages() {
    let file: Value =
        serde_json::from_str(&std::fs::read_to_string(path()).expect("fixture")).expect("json");
    let bytes = |v: &Value| hex::decode(v.as_str().expect("hex string")).expect("hex");
    let mut i = handshake(INITIATOR_STATIC, INITIATOR_EPHEMERAL, true);
    let mut r = handshake(RESPONDER_STATIC, RESPONDER_EPHEMERAL, false);
    noise::hs_read(&mut r, &bytes(&file["handshake"][0])).expect("m1");
    noise::hs_write(&mut r).expect("m2");
    noise::hs_write(&mut i).expect("own m1");
    noise::hs_read(&mut i, &bytes(&file["handshake"][1])).expect("m2");
    noise::hs_read(&mut r, &bytes(&file["handshake"][2])).expect("m3");
    let mut cipher = Cipher::new(r).expect("cipher");
    for step in file["transport"].as_array().expect("transport") {
        if step["from"] != "initiator" {
            continue;
        }
        let mut frame = None;
        for m in step["messages"].as_array().expect("messages") {
            frame = cipher.open(&bytes(m)).expect("open");
        }
        let decoded: ClientFrame =
            codec::decode(Format::MsgPack, &frame.expect("whole frame")).expect("decode");
        assert_eq!(serde_json::to_value(&decoded).expect("json"), step["frame"]);
    }
}
