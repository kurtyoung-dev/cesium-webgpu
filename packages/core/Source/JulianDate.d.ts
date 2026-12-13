/**
 * Type declarations for JulianDate.js.
 */

export interface LeapSecondLike {
  julianDate: JulianDate;
  offset: number;
}

export interface GregorianDateLike {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
  isLeapSecond?: boolean;
}

declare class JulianDate {
  dayNumber: number;
  secondsOfDay: number;

  constructor(
    julianDayNumber?: number,
    secondsOfDay?: number,
    timeStandard?: number,
  );

  clone(result?: JulianDate): JulianDate;
  equals(right?: JulianDate | null): boolean;
  equalsEpsilon(right: JulianDate | null | undefined, epsilon: number): boolean;
  toString(): string;

  static leapSeconds: LeapSecondLike[];
  static fromGregorianDate(
    date: GregorianDateLike,
    result?: JulianDate,
  ): JulianDate;
  static fromDate(date: Date, result?: JulianDate): JulianDate;
  static fromIso8601(iso8601String: string, result?: JulianDate): JulianDate;
  static now(result?: JulianDate): JulianDate;
  static toGregorianDate(
    julianDate: JulianDate,
    result?: GregorianDateLike,
  ): GregorianDateLike;
  static toDate(julianDate: JulianDate): Date;
  static toIso8601(julianDate: JulianDate, precision?: number): string;
  static clone(
    julianDate: JulianDate | undefined,
    result?: JulianDate,
  ): JulianDate | undefined;
  static compare(left: JulianDate, right: JulianDate): number;
  static equals(left?: JulianDate | null, right?: JulianDate | null): boolean;
  static equalsEpsilon(
    left: JulianDate | null | undefined,
    right: JulianDate | null | undefined,
    epsilon: number,
  ): boolean;
  static totalDays(julianDate: JulianDate): number;
  static secondsDifference(left: JulianDate, right: JulianDate): number;
  static daysDifference(left: JulianDate, right: JulianDate): number;
  static computeTaiMinusUtc(julianDate: JulianDate): number;
  static addSeconds(
    julianDate: JulianDate,
    seconds: number,
    result: JulianDate,
  ): JulianDate;
  static addMinutes(
    julianDate: JulianDate,
    minutes: number,
    result: JulianDate,
  ): JulianDate;
  static addHours(
    julianDate: JulianDate,
    hours: number,
    result: JulianDate,
  ): JulianDate;
  static addDays(
    julianDate: JulianDate,
    days: number,
    result: JulianDate,
  ): JulianDate;
  static lessThan(left: JulianDate, right: JulianDate): boolean;
  static lessThanOrEquals(left: JulianDate, right: JulianDate): boolean;
  static greaterThan(left: JulianDate, right: JulianDate): boolean;
  static greaterThanOrEquals(left: JulianDate, right: JulianDate): boolean;
}

export default JulianDate;
