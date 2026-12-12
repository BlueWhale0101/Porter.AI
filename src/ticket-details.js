import { z } from 'zod';

const detail = z.string().trim().min(1).max(256);
const seat = z.object({
  admissionId: detail.optional(),
  section: detail.optional(),
  level: detail.optional(),
  row: detail.optional(),
  seat: detail.optional(),
}).strict().refine(value => value.section || value.level || value.row || value.seat, {
  message: 'A seat assignment must include a section, level, row or seat',
});

export const ticketDetailsSchema = z.object({
  seats: z.array(seat).min(1).max(100).optional(),
  generalAdmission: z.literal(true).optional(),
  confirmationReference: detail.optional(),
}).strict().refine(value => !(value.seats && value.generalAdmission), {
  message: 'Use seat assignments or general admission for an artifact',
});
