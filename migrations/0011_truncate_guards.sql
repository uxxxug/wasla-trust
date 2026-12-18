-- ============================================================================
-- الغرض: إغلاقُ ثغرةِ `truncate` (F-17). ثلاثةُ جداولَ تحميها مشغّلاتُ صفٍّ `before update or delete`، لكنّ
--   `truncate` لا يُطلقُ مشغّلاتِ الصفّ، فيمسحُها كلَّها من يملكُ صلاحيّةَ `truncate` (أو مالكُ الجدول):
--   - `trust_contact_otp` (`0007`، والحارسُ معدَّلٌ في `0010`): رموزُ OTP وأثرُ استهلاكِها؛ ويصلُه أيضاً
--     `truncate trust_account cascade` عبرَ مفتاحِه الأجنبيّ.
--   - `trust_verification_case` (`0006`): قضايا التحقّق.
--   - `trust_account_audit` (`0004`): سجلُّ تدقيقِ الحسابات «إلحاقيٌّ فقط».
--   أمّا `trust_verification_decision` و`trust_verification_access` (`0006`) و`trust_outbox` (`0007`)
--   و`trust_outbox_delivery` (`0008`) و`trust_outbox_requeue` (`0009`) فلها حارسُ `truncate` من قبل.
--
-- ## حدودُ الحماية (نموذجُ التهديد)
--
-- مشغّلُ `before truncate` يمنعُ المسحَ الخطأَ أو المتتابعَ (`cascade`) من دورِ الخدمةِ وأيِّ دورٍ يملكُ صلاحيّةَ
-- `truncate`. **لا يحمي من superuser ولا من مالكِ الجدول**: كلاهما يستطيعُ `alter table … disable trigger` أو
-- `drop trigger` أو `session_replication_role = replica`. الحمايةُ من هؤلاء خارجَ القاعدة: فصلُ مالكِ المخطّطِ عن
-- دورِ التشغيل، والنسخُ الاحتياطيُّ، وسلسلةُ التجزئةِ حيثُ وُجِدت.
--
-- لا تعديلَ لهجرةٍ مطبَّقة. لا تراجعَ آليّ؛ إزالةُ الحارسِ قرارٌ صريحٌ بهجرةٍ جديدة.
-- ============================================================================

create or replace function trust_no_truncate() returns trigger
language plpgsql as $$
begin
  raise exception '% is never truncated', tg_table_name;
end;
$$;

drop trigger if exists trust_contact_otp_no_truncate on trust_contact_otp;
create trigger trust_contact_otp_no_truncate
  before truncate on trust_contact_otp
  for each statement execute function trust_no_truncate();

drop trigger if exists trust_verification_case_no_truncate on trust_verification_case;
create trigger trust_verification_case_no_truncate
  before truncate on trust_verification_case
  for each statement execute function trust_no_truncate();

drop trigger if exists trust_account_audit_no_truncate on trust_account_audit;
create trigger trust_account_audit_no_truncate
  before truncate on trust_account_audit
  for each statement execute function trust_no_truncate();
