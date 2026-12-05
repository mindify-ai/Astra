# A Cloud Run custom URL (NAME.cloud.run): Google answers for the name and sends it straight to the relay, which
# serves the web app beside its API (ASTRA_WEB_DIR in its image). Terraform opens the relay's ingress for it
# (relay.tf) and leaves out the load balancer, certificate, DNS and web bucket; the mapping itself is made once with
# gcloud, because Terraform can't manage custom URLs:
#
#   gcloud beta run domain-mappings create --region <region> --service <relay service> --domain <name>.cloud.run
#
# The name is unique across Google Cloud, and deleting its mapping releases it to anyone at once. There is no call
# to move it to another service: to put a different service behind it, keep the mapping and point
# relay_service_name at the service that holds it instead (goastra.tfvars does).
