/** Customer email. Resend's free tier in production; an in-memory outbox in tests. */
export interface Mailer {
  send(msg: { to: string; subject: string; text: string }): Promise<string | null>;
}

export class MemoryMailer implements Mailer {
  sent: { to: string; subject: string; text: string }[] = [];
  async send(msg: { to: string; subject: string; text: string }) {
    this.sent.push(msg);
    return `mem_${this.sent.length}`;
  }
}

export function resendMailer(apiKey: string, from: string, f: typeof fetch = fetch): Mailer {
  return {
    async send({ to, subject, text }) {
      const res = await f("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to: [to], subject, text }),
      });
      if (!res.ok) throw new Error(`email send failed: HTTP ${res.status}`);
      const body = (await res.json()) as { id?: string };
      return body.id ?? null;
    },
  };
}
