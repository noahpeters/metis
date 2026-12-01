output "metis_mcp_access_issuer" {
  value = local.metis_mcp_issuer
}

output "metis_mcp_access_audience" {
  value = cloudflare_zero_trust_access_application.metis_mcp.aud
}

output "metis_mcp_operator_email" {
  value = local.metis_mcp_operator
}
