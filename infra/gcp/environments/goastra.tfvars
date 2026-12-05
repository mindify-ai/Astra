# Astra at https://goastra.cloud.run: the hosted deployment's public settings. Nothing here is a secret.
#   terraform apply -var-file=environments/goastra.tfvars
# terraform.tfvars (git-ignored) still sets project_id, and the Stripe keys come from the environment:
#   export TF_VAR_stripe_secret_key='rk_live_…' TF_VAR_stripe_webhook_secret='whsec_…'

domain          = "goastra.cloud.run"
create_dns_zone = true

# Astra Member in Stripe (Mindify AI Inc., live mode). The webhook endpoint (we_1UjBcmJhtf8ntAD88LK86N8b) already
# sends its six events to https://goastra.cloud.run/v1/billing/webhook; its signing secret is the whsec_ above.
stripe_pro_price_id            = "price_1UjBcNJhtf8ntAD8kI3jiBiC" # Astra Member, US$10 a month
stripe_portal_configuration_id = "bpc_1UjBcaJhtf8ntAD8dvQJCR2W"   # returns to https://goastra.cloud.run/settings
