export function emailAllowed(email, domain = "from-trees.com") {
  const normalized = String(email || "").trim().toLowerCase();
  return normalized.endsWith(`@${domain}`) && normalized.slice(0, -(domain.length + 1)).length > 0;
}

// The verified Custos address and existing Métis account can be different.
export function mappedAccount(env, subject) {
  if (typeof subject !== 'string' || !subject) return null;
  const accounts = JSON.parse(env.CUSTOS_IDENTITIES ?? '{}');
  const account = Object.hasOwn(accounts, subject) && accounts[subject];
  if (!account || typeof account.email !== 'string' || !emailAllowed(account.email)) return null;
  return { subject, email: account.email.trim().toLowerCase() };
}
