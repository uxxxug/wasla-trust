/**
 * الغرض: أصغرُ واجهةِ قاعدةٍ يحتاجها مخزنُ الثقةِ في PostgreSQL — حوضٌ يُعيرُ اتصالاً، واتصالٌ يُنفّذُ عبارة.
 * الحالة: منفَّذ (TR-3). `pg.Pool` من مكتبةِ `pg` يطابقُ هذا الشكلَ كما هو؛ ولا ORM.
 * ينتمي إلى: trust/store
 */

export interface PgClient {
  query<R = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
  release(error?: Error | boolean): void;
}

export interface PgPool {
  connect(): Promise<PgClient>;
}
