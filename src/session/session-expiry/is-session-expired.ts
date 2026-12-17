export default function isSessionExpired(absoluteExpiresAt?: string): boolean {
  if (!absoluteExpiresAt) {
    return false;
  }

  const expiryTime = Date.parse(absoluteExpiresAt);
  return !Number.isFinite(expiryTime) || Date.now() >= expiryTime;
}
