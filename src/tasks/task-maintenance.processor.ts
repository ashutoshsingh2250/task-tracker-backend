import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import type { Transporter } from 'nodemailer';
import {
  REMINDER_EMAIL_SENDER,
  TASK_MAINTENANCE_QUEUE,
  TASK_REMINDER_QUEUE,
  type ReminderEmail,
  type ReminderEmailSender,
  TaskMaintenanceService,
  taskMaintenanceInterval,
} from './task-maintenance.service.js';

export const TASK_MAINTENANCE_SCHEDULER = 'task-maintenance-sweep';

@Processor(TASK_MAINTENANCE_QUEUE, { concurrency: 1 })
export class TaskMaintenanceProcessor extends WorkerHost {
  constructor(private readonly maintenance: TaskMaintenanceService) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name !== 'sweep') return;
    await this.maintenance.sweep();
  }
}

@Processor(TASK_REMINDER_QUEUE, { concurrency: 5 })
export class TaskReminderProcessor extends WorkerHost {
  constructor(private readonly maintenance: TaskMaintenanceService, @Inject(REMINDER_EMAIL_SENDER) private readonly sender: ReminderEmailSender) {
    super();
  }

  async process(job: Job<ReminderEmail>): Promise<void> {
    if (job.name === 'deliver') await this.maintenance.deliverReminder(job.data, this.sender);
  }
}

@Injectable()
export class TaskMaintenanceScheduler implements OnApplicationBootstrap {
  constructor(@InjectQueue(TASK_MAINTENANCE_QUEUE) private readonly queue: Queue) {}

  onApplicationBootstrap(): void {
    void this.queue.upsertJobScheduler(TASK_MAINTENANCE_SCHEDULER, { every: taskMaintenanceInterval }, { name: 'sweep', opts: { removeOnComplete: true, removeOnFail: 100 } }).catch(() => undefined);
  }
}

export function taskReminderSender(transport: Transporter, from: string): ReminderEmailSender {
  return {
    async send(recipient, message) {
      const hindi = message.locale === 'hi';
      const dueAt = `${message.dueAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
      await transport.sendMail({
        from: { name: 'Task Tracker', address: from },
        to: recipient,
        subject: hindi ? 'आपका Task Tracker कार्य समय से पहले पूरा करें' : 'A task is overdue on Task Tracker',
        text: hindi ? `यह कार्य समय से पहले पूरा करें: ${message.title}\nदेय समय: ${dueAt}` : `This task is overdue: ${message.title}\nDue: ${dueAt}`,
      });
    },
  };
}