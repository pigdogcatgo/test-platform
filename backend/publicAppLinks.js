export function httpsUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    // The operator may leave a link unconfigured.
  }
  return null;
}

export function publicAppLinks() {
  return {
    privacyPolicyUrl: httpsUrl(process.env.PRIVACY_POLICY_URL),
    supportUrl: httpsUrl(process.env.SUPPORT_URL)
  };
}
