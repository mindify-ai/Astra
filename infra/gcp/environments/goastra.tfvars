# Astra at https://goastra.cloud.run: the hosted deployment's public settings. Nothing here is a secret.
#   terraform apply -var-file=environments/goastra.tfvars
# terraform.tfvars (git-ignored) still sets project_id, and the secret keys come from the environment:
#   export TF_VAR_stripe_secret_key='rk_live_…' TF_VAR_stripe_webhook_secret='whsec_…' TF_VAR_clerk_secret_key='sk_…'

# A Cloud Run custom URL: Google answers for it and sends it straight to the relay, which serves the web app too.
# No load balancer, certificate or DNS zone (run_url.tf).
domain = "goastra.cloud.run"
# The service goastra.cloud.run is mapped to. A custom URL can't move between services without being released, so
# the relay runs as the service that holds it.
relay_service_name = "astra-cloud-service"

# Astra Member in Stripe (Mindify AI Inc., live mode). The webhook endpoint (we_1UjEzuJhtf8ntAD8aztgMQv7) sends its
# six events to https://goastra.cloud.run/v1/billing/webhook; its signing secret is the whsec_ above. An older
# endpoint on the same address (we_1UjBcmJhtf8ntAD88LK86N8b) is disabled: the relay never held its secret, so every
# delivery from it failed as badSignature. Keep one endpoint per address.
# One product per plan, each named as the apps name it (fixtures/member-plans.json); the price nicknames and lookup
# keys match. The portal configuration lets members switch between the three: an upgrade is charged pro rata at
# once, a downgrade waits for the end of the paid month, and switching keeps a trial.
stripe_pro_price_id            = "price_1UjBcNJhtf8ntAD8kI3jiBiC" # Astra Member Sync · $10 a month (USD), astra_member_sync_monthly
stripe_member_pro_price_id     = "price_1UmmUdJhtf8ntAD8MGlMf6A7" # Astra Member Pro · $20 a month (USD), astra_member_pro_monthly
stripe_member_max_price_id     = "price_1UmmUjJhtf8ntAD8GFtcBWcu" # Astra Member Max · $100 a month (USD), astra_member_max_monthly
stripe_portal_configuration_id = "bpc_1UjBcaJhtf8ntAD8dvQJCR2W"   # returns to https://goastra.cloud.run/settings

# Astra accounts (Clerk): how people sign in to sync. The publishable key is public; the relay image's web build
# takes the same one (`terraform output image_build_args`). The secret key is TF_VAR_clerk_secret_key above.
clerk_publishable_key = "pk_test_aGVscGZ1bC1icmVhbS0zMTIwLmNsZXJrLmFjY291bnRzLmRldiQ"
