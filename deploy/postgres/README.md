# أدوارُ PostgreSQL لـTrust: خطّةُ التفعيل

**الحالة: خطّةٌ مختبَرةٌ محلّيًّا، لا نشر.** لا خادمَ ولا قاعدةَ إنتاجيّةَ لـTrust بعد (`deploy/systemd/README.md`). كلُّ خطوةٍ أدناه
**إجراءُ مالك** على مضيفٍ تملكُه WASLA، ولا ينفّذُها وكيل. القرار في `docs/adr/0002-runtime-role-separation.md`، والخطرُ S-17 في
`docs/SECURITY.md`.

| الملفّ | ما يفعل |
| --- | --- |
| `trust-roles.sql` | يُنشئُ `wasla_trust_owner` و`wasla_trust_app` (`NOLOGIN`، بلا كلمةِ مرور)، ويجعلُ المالكَ مالكَ القاعدةِ والمخطّطِ وكلِّ كائن، ويمنحُ دورَ التشغيلِ `DML` وحدَه. قابلٌ للإعادة. |

## ما يُثبِتُه الاختبار

`tests/pg/runtime-roles.test.ts` (يحتاجُ `DATABASE_URL` لدورٍ خارق) يُنشئُ قاعدتَين مؤقّتتَين: `<db>_rr_fresh` (السكربتُ ثمَّ الهجرةُ
بالمالك) و`<db>_rr_existing` (الهجرةُ بالخارقِ ثمَّ السكربت، أي مضيفٌ قائم). على كلتَيهما: لا جدولَ يقبلُ `TRUNCATE` من دورِ
التشغيل، ولا `CREATE`/`ALTER`/`DROP`/`DISABLE TRIGGER`/جدولَ مؤقّت/`session_replication_role`/كتابةَ سجلِّ الهجرات، والخادمُ
الحقيقيُّ (`bootFromEnv`) وأدواتُ `dist/ops` تعملُ بدورِ التشغيل. الأوامرُ في `docs/TESTING.md`.

## الخطوات (إجراءُ مالك)

**0. قبلَ البدء.** نسخةٌ احتياطيّةٌ مُتحقَّقٌ منها (`pg_dump -Fc`) واستعادتُها تجريبيًّا في قاعدةٍ أخرى. أوقِف الخادمَ والناقلَ
(`systemctl stop trust-outbox-relay.service trust-outbox-status.timer`) لأنّ نقلَ الملكيّةِ يأخذُ أقفالًا حصريّة.

**1. السكربت بدورٍ خارق** (على المضيف، اتّصالٌ محلّيّ):

```sh
psql -v ON_ERROR_STOP=1 -d wasla_trust -f deploy/postgres/trust-roles.sql
```

على مضيفٍ قائمٍ ينقلُ ملكيّةَ ما يملكُه الخارقُ إلى `wasla_trust_owner`، ولا يلمسُ أعضاءَ الامتدادات (`pgcrypto`). الإعادةُ لا
تغيّرُ شيئًا.

**2. كلماتُ المرور تفاعليًّا**، ولا تُكتَبُ في أمرٍ ولا في سجلّ:

```sh
psql -d wasla_trust
\password wasla_trust_owner
\password wasla_trust_app
alter role wasla_trust_owner login;
alter role wasla_trust_app login;
```

`\password` يُرسلُ بصمةً لا النصّ، فلا يظهرُ في `~/.psql_history` ولا في `log_statement`. لا تستعمل `ALTER ROLE … PASSWORD '…'`.

**3. الروابط.**

| الاستعمال | `DATABASE_URL` |
| --- | --- |
| `npm run db:migrate` (`scripts/db-migrate.mjs`) وقتَ النشرِ وحدَه | `postgres://wasla_trust_owner:…@127.0.0.1/wasla_trust` |
| الخادم و`/etc/wasla-trust/*.env` لوحداتِ `deploy/systemd/` | `postgres://wasla_trust_app:…@127.0.0.1/wasla_trust` |

رابطُ المالكِ لا يوضعُ في ملفِّ بيئةٍ دائم. يُمرَّرُ لأمرِ الهجرةِ ثمّ يُنسى.

**4. التحقّق** (بدورٍ خارق):

```sql
-- كلاهما f في كلِّ عمود:
select rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
  from pg_roles where rolname like 'wasla_trust_%';
-- صفر:
select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relowner <> 'wasla_trust_owner'::regrole
   and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass
                   and d.objid = c.oid and d.deptype = 'e');
-- صفر:
select count(*) from pg_tables where schemaname = 'public'
   and (has_table_privilege('wasla_trust_app', schemaname||'.'||tablename, 'TRUNCATE')
     or has_table_privilege('wasla_trust_app', schemaname||'.'||tablename, 'TRIGGER'));
-- f f:
select has_schema_privilege('wasla_trust_app', 'public', 'CREATE'),
       has_database_privilege('wasla_trust_app', current_database(), 'TEMPORARY');
```

ثمّ شغّل الخادمَ والناقل، وتأكّد من `GET /healthz` ومن `node dist/ops/outbox-status.js` (`0`).

**5. الاسترجاع.** السكربتُ لا يحذفُ بيانات. يكفي أن تعيدَ الرابطَين إلى الدورِ السابقِ وتعيدَ تشغيلَ الخدمات. لإلغاءِ الدخولِ بالدورَين:
`alter role wasla_trust_app nologin; alter role wasla_trust_owner nologin;`. إعادةُ الملكيّةِ إلى الخارقِ ليست ضروريّة، والأدوارُ
تبقى بلا ضرر. لا تحذفها ما دامت تملكُ كائنات.

## حدودٌ معروفة

- المالكُ يُطفئُ زنادَ جداولِه (`ALTER TABLE … DISABLE TRIGGER USER`)، ولذلك يُستعمَلُ للهجرةِ وحدَها.
- دورُ التشغيلِ يستطيعُ `LOCK TABLE … ACCESS EXCLUSIVE` على ما يملكُ عليه `UPDATE`. هذا خطرُ تعطيلٍ، لا خطرُ سلامةِ بيانات.
- النسخُ الاحتياطيُّ بـ`pg_dump` يعملُ بالمالكِ أو بالخارق. لم يُعرَّف دورٌ للنسخِ بعد (بندٌ مفتوح).
- CI ما زالَ يتّصلُ بالخارقِ لبقيّةِ الاختبارات. هذا الاختبارُ وحدَه يتّصلُ بالدورَين.
