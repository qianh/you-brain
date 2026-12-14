/** S3 签名链接是否已过期(留 1 分钟余量);没有签名参数的链接不会过期。daemon 和网页共用。 */
export function signedUrlExpired(url: string, now: number = Date.now()): boolean {
  const date = /[?&]X-Amz-Date=(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/u.exec(url);
  const expires = /[?&]X-Amz-Expires=(\d+)/u.exec(url);
  if (!date || !expires) return false;
  const [year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0] = date.slice(1).map(Number);
  return now > Date.UTC(year, month - 1, day, hour, minute, second) + Number(expires[1]) * 1000 - 60_000;
}
