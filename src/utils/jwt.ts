export class Jwt {
  //Returns payload of JWT
  static parseJwt(token: string) {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
  }

  static isJwtExpired(token: string | undefined): boolean {
    if (!token) return true;
    try {
      // JWT expiry is in epoch seconds. Local clock times can repeat when daylight saving ends.
      const exp: unknown = this.parseJwt(token)?.exp;
      return typeof exp !== 'number' || !Number.isFinite(exp) || exp <= Date.now() / 1000;
    } catch {
      return true;
    }
  }
}
