import type { SmtpConnector, SmtpTarget } from "../../src/mail/smtp.js";

/** 内存里的发信服务器，不走网络。 */
export class FakeSmtp {
  logins: SmtpTarget[] = [];
  sent: Array<{ from: string; to: string[]; raw: string }> = [];
  rejected: string[] = [];
  /** 登录阶段抛出。 */
  beforeLogin: (target: SmtpTarget) => Promise<void> = async () => undefined;
  /** 正文交出去之后抛出。 */
  afterHanded: () => Promise<void> = async () => undefined;

  readonly connect: SmtpConnector = async (target) => {
    this.logins.push(target);
    await this.beforeLogin(target);
    let handed = false;
    return {
      get handed() {
        return handed;
      },
      send: async (envelope, raw) => {
        handed = true;
        await this.afterHanded();
        this.sent.push({ ...envelope, raw: raw.toString("utf8") });
        return { rejected: this.rejected };
      },
      close: () => undefined,
    };
  };
}
