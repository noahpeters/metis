variable "cloudflare_account_id" {
  description = "Cloudflare account that owns the Metis production resources."
  type        = string
  default     = "125d8016e23830dcaf86de127ce90576"
}

variable "cloudflare_api_token" {
  description = "Cloudflare API token. Supply with TF_VAR_cloudflare_api_token; never commit it."
  type        = string
  sensitive   = true
}
