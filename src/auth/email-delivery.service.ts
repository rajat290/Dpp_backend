import { Injectable, ServiceUnavailableException } from '@nestjs/common';

type EmailMessage = { to: string; subject: string; text: string };

@Injectable()
export class EmailDeliveryService {
  async send(message: EmailMessage): Promise<void> {
    const endpoint = process.env.EMAIL_DELIVERY_URL;
    const token = process.env.EMAIL_DELIVERY_TOKEN;
    if (!endpoint || !token) {
      if (process.env.NODE_ENV === 'production') {
        throw new ServiceUnavailableException({ code: 'EMAIL_DELIVERY_UNAVAILABLE', message: 'Email delivery is not configured.' });
      }
      // Local development only: expose the action URL in the API terminal, never in an HTTP response.
      process.stdout.write(`[development email] to=${message.to} subject=${message.subject}\n${message.text}\n`);
      return;
    }
    let url: URL;
    try { url = new URL(endpoint); } catch { throw new ServiceUnavailableException('EMAIL_DELIVERY_URL must be a valid HTTPS URL.'); }
    if (url.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
      throw new ServiceUnavailableException('Production email delivery must use HTTPS.');
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(message),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new ServiceUnavailableException({ code: 'EMAIL_DELIVERY_UNAVAILABLE', message: 'The email delivery service could not be reached.' });
    }
    if (!response.ok) {
      throw new ServiceUnavailableException({ code: 'EMAIL_DELIVERY_UNAVAILABLE', message: 'The email delivery service rejected the message.' });
    }
  }
}
