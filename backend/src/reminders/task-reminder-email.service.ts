import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class TaskReminderEmailService {
  constructor(private readonly configService: ConfigService) {}

  async sendReminder(input: {
    taskId: string;
    email: string;
    name: string;
    title: string;
    dueAt: Date;
  }) {
    const apiKey = this.configService.get<string>('RESEND_API_KEY');
    const from = this.configService.get<string>('RESEND_FROM');
    if (!apiKey || !from) {
      throw new Error(
        'RESEND_API_KEY and RESEND_FROM must be configured to send reminders',
      );
    }

    const dueAt = input.dueAt.toLocaleString('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'UTC',
    });
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `taskflow-reminder/${input.taskId}/${input.dueAt.getTime()}`,
      },
      body: JSON.stringify({
        from,
        to: [input.email],
        subject: `Task due: ${input.title}`,
        text: `Hi ${input.name},\n\nYour TaskFlow task "${input.title}" is due at ${dueAt} UTC.\n\nOpen TaskFlow to review it.`,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const details = (await response.text()).slice(0, 500);
      throw new Error(
        `Resend email API returned ${response.status}${details ? `: ${details}` : ''}`,
      );
    }
  }
}
