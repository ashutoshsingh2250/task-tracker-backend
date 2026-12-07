import nodemailer from 'nodemailer';
import { describe, expect, it, vi } from 'vitest';
import { taskReminderSender } from './task-maintenance.processor.js';

describe('task reminder email', () => {
  it('renders English and Hindi task reminders with UTC due time', async () => {
    const transport = nodemailer.createTransport({ jsonTransport: true });
    const sendMail = vi.spyOn(transport, 'sendMail');
    const sender = taskReminderSender(transport, 'no-reply@example.test');
    const dueAt = new Date('2026-12-08T10:15:00Z');
    await sender.send('person@example.test', { locale: 'en', title: 'Restock aisle 4', dueAt });
    await sender.send('person@example.test', { locale: 'hi', title: 'Restock aisle 4', dueAt });
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(sendMail.mock.calls[0][0]).toMatchObject({ to: 'person@example.test', subject: 'A task is overdue on Task Tracker' });
    expect(sendMail.mock.calls[0][0].text).toContain('2026-12-08 10:15 UTC');
    expect(sendMail.mock.calls[1][0].subject).toContain('Task Tracker');
    expect(sendMail.mock.calls[1][0].text).toContain('देय समय');
  });
});
