import { BadRequestException } from '@nestjs/common';

export interface ParsedCalendarDate {
  dateStr: string;
  year: number;
  month: number;
  day: number;
}

/**
 * Parses a calendar date ('YYYY-MM-DD', ISO string, or Date) strictly without
 * local/UTC midnight timezone drift.
 */
export function parseCalendarDate(
  value: string | Date | unknown,
  fieldName = 'date',
): ParsedCalendarDate {
  if (value == null || value === '') {
    throw new BadRequestException(`${fieldName} is required`);
  }

  let year: number;
  let month: number;
  let day: number;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(trimmed);
    if (!match) {
      throw new BadRequestException(
        `Invalid ${fieldName} format. Expected YYYY-MM-DD`,
      );
    }
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else if (value instanceof Date) {
    if (isNaN(value.getTime())) {
      throw new BadRequestException(`Invalid ${fieldName}`);
    }
    // Date objects constructed from 'YYYY-MM-DD' are UTC midnight; use UTC fields
    // for exact UTC midnight, and local fields for local noon/midnight Date objects.
    const isUtcMidnight =
      value.getUTCHours() === 0 &&
      value.getUTCMinutes() === 0 &&
      value.getUTCSeconds() === 0 &&
      value.getUTCMilliseconds() === 0;
    year = isUtcMidnight ? value.getUTCFullYear() : value.getFullYear();
    month = (isUtcMidnight ? value.getUTCMonth() : value.getMonth()) + 1;
    day = isUtcMidnight ? value.getUTCDate() : value.getDate();
  } else {
    throw new BadRequestException(`Invalid ${fieldName}`);
  }

  // Validate real calendar date (e.g., reject 2026-02-30 or month 13)
  const probe = new Date(year, month - 1, day, 12, 0, 0);
  if (
    probe.getFullYear() !== year ||
    probe.getMonth() !== month - 1 ||
    probe.getDate() !== day
  ) {
    throw new BadRequestException(`Invalid calendar ${fieldName}`);
  }

  const dateStr = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { dateStr, year, month, day };
}

/**
 * Safely converts a DATEONLY string or Date to 'YYYY-MM-DD' without UTC shift.
 */
export function toDateOnlyStr(value: Date | string | unknown): string {
  if (value == null || value === '') return '';
  try {
    return parseCalendarDate(value).dateStr;
  } catch {
    if (typeof value === 'string') return value.split('T')[0];
    return '';
  }
}

/**
 * Extracts integer calendar year from a DATEONLY value safely.
 */
export function getYearFromDateOnly(value: Date | string | unknown): number {
  return parseCalendarDate(value).year;
}

/**
 * Returns today's calendar date string ('YYYY-MM-DD') in the specified timezone.
 */
export function getTodayDateStr(timeZone = 'Asia/Kolkata'): string {
  return new Date().toLocaleDateString('en-CA', { timeZone });
}

/**
 * Computes exact whole-day difference (laterDateStr - earlierDateStr) using
 * noon anchor timestamps so DST transitions cannot shift day counts.
 */
export function diffCalendarDays(
  laterDateStr: string,
  earlierDateStr: string,
): number {
  const a = parseCalendarDate(laterDateStr);
  const b = parseCalendarDate(earlierDateStr);
  const aNoon = new Date(a.year, a.month - 1, a.day, 12, 0, 0);
  const bNoon = new Date(b.year, b.month - 1, b.day, 12, 0, 0);
  return Math.round(
    (aNoon.getTime() - bNoon.getTime()) / (1000 * 60 * 60 * 24),
  );
}

/**
 * Checks whether two inclusive 'YYYY-MM-DD' date ranges [aFrom, aTo] and [bFrom, bTo] overlap.
 */
export function datesOverlapInclusive(
  aFrom: string,
  aTo: string,
  bFrom: string,
  bTo: string,
): boolean {
  return aFrom <= bTo && aTo >= bFrom;
}
