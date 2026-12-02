import { ConfigService } from '@nestjs/config';

import { TaskReminderEmailService } from './task-reminder-email.service.js';

describe('TaskReminderEmailService', () => {
  it('rejects sending when Resend settings are missing so the queue can retry', async () => {
    const config = {
      get: vi.fn(() => ''),
    } as unknown as ConfigService;
    const service = new TaskReminderEmailService(config);

    await expect(
      service.sendReminder({
        email: 'owner@example.com',
        name: 'Task owner',
        title: 'Review release',
        dueAt: new Date('2027-01-10T16:30:00.000Z'),
      }),
    ).rejects.toThrow('RESEND_API_KEY and RESEND_FROM must be configured');
  });
});
