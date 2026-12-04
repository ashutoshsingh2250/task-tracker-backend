import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { RequestValidationError } from './problems.js';

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;

/** Query parameters for a cursor-paginated list (PROJECT_SPEC.md Section 9). */
export class PageQueryDto {
  @ApiPropertyOptional({ description: `Page size, 1 to ${MAX_PAGE_SIZE}.`, default: DEFAULT_PAGE_SIZE, example: '50' })
  @IsOptional()
  @Matches(/^(?:[1-9]\d?|100)$/, { message: `Must be a whole number from 1 to ${MAX_PAGE_SIZE}.` })
  limit?: string;

  @ApiPropertyOptional({ description: 'The nextCursor of the previous page.' })
  @IsOptional()
  @IsString()
  @MaxLength(400)
  cursor?: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Position after the last item of the previous page, in (name, id) order. */
export interface NameCursor {
  name: string;
  id: string;
}

export interface PageRequest {
  limit: number;
  after: NameCursor | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function encodeCursor(cursor: NameCursor): string {
  return Buffer.from(JSON.stringify([cursor.name, cursor.id])).toString('base64url');
}

function decodeCursor(cursor: string): NameCursor {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string' && UUID.test(value[1])) {
      return { name: value[0], id: value[1] };
    }
  } catch {
    // reported below
  }
  throw new RequestValidationError([{ field: 'cursor', messages: ['Use the nextCursor from the previous page.'] }]);
}

export function pageRequest(query: { limit?: string; cursor?: string }): PageRequest {
  return {
    limit: query.limit ? Number(query.limit) : DEFAULT_PAGE_SIZE,
    after: query.cursor ? decodeCursor(query.cursor) : null,
  };
}

/** A Prisma filter for the rows after the cursor, for lists ordered by name, then id. */
export function afterNameCursor(after: NameCursor | null) {
  if (!after) {
    return {};
  }
  return { OR: [{ name: { gt: after.name } }, { name: after.name, id: { gt: after.id } }] };
}

export const NAME_ORDER = [{ name: 'asc' as const }, { id: 'asc' as const }];

/** Turns limit + 1 fetched rows into a page. */
export function toPage<R extends NameCursor, T>(rows: R[], limit: number, view: (row: R) => T): Page<T> {
  return toKeyedPage(rows, limit, (row) => row.name, view);
}

/** Like toPage, for lists ordered by another string key (an ISO date, for example), then id. */
export function toKeyedPage<R extends { id: string }, T>(rows: R[], limit: number, key: (row: R) => string, view: (row: R) => T): Page<T> {
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  const last = items.at(-1);
  return { items: items.map(view), nextCursor: more && last ? encodeCursor({ name: key(last), id: last.id }) : null };
}
