# Dashboard و API

## التشغيل

```bash
npm run dashboard                          # http://localhost:8787
node dist/src/cli.js dashboard --port 9000 --host 0.0.0.0 \
  --data-dir ./mydata --workspace ./myws
```

الخادم يربط `0.0.0.0` (صالح لبيئات المعاينة)، كل روابط الواجهة **نسبية** — المتصفح لا يحتاج لأي استدعاء localhost آخر.

## أقسام اللوحة

| القسم | المحتوى |
|-------|---------|
| الشريط العلوي | الحالة (running/stopped)، اسم المزوّد، حالة الاتصال الحي (● live)، أزرار New Task / Stop / Resume |
| المؤشرات | مهام/مكتملة/فاشلة، خطوات منجزة، موافقات معلّقة، سجلات ذاكرة، عدد الأحداث |
| **Agents** (5 بطاقات) | الدور، الحالة (idle/busy بنبض)، الخطوة الحالية، عدد الرسائل، آخر نشاط، شرائح القدرات |
| **Tasks** | قائمة المهام مع شريط تقدم؛ اختيار يعرض **تفصيل الـ DAG**: كل خطوة بأيقونتها وحالتها وتبعياتها ومحاولاتها ووكيلها ونتيجتها/خطأها + الحكم النهائي |
| **Approval Gate** | البطاقات المعلّقة بخطر (high/medium/low) وزرّي Approve/Reject + السجل |
| **Live Log** | كل الأحداث عبر SSE: مستوى + نوع + رسالة، فلاتر (مستوى/نص)، autoscroll، مسح |
| **Project Memory** | بحث TF-IDF في القرارات/النتائج/الأحكام |

## API المرجعي

كل النجوب JSON، أخطاء `{ "error": "…" }`، CORS مفتوح.

### قراءة

| Method | المسار | الوصف |
|--------|--------|-------|
| GET | `/api/state` | لقطة كاملة: system + agents + tasks + approvals + metrics |
| GET | `/api/events?after=N` | أحداث بعد معرّف N (استعلام التأخّر) |
| GET | `/api/stream?after=N` | **SSE** — تأريخ ثم مباشر (أحداث `ares` + heartbeat) |
| GET | `/api/memory?q=…` | بحث الذاكرة (مرتّب بالدرجة) |
| GET | `/api/tasks/:id` | تفصيل مهمة + verdict + ملخص تقرير الاختبار |

### كتابة

| Method | المسار | الجسم | الوصف |
|--------|--------|-------|-------|
| POST | `/api/tasks?run=1` | TaskSpec | تقديم مهمة (وتشغيلها بـ run=1) → `201 {id}` |
| POST | `/api/tasks/:id/run` | — | بدء مهمة مقُدَّمة → `202` |
| POST | `/api/system/stop` | `{reason?}` | إيقاف كل العمليات |
| POST | `/api/system/resume` | `{taskId}` | استئناف مهمة موقوفة/فاشلة |
| POST | `/api/approvals/:id` | `{decision:"approved"\|"rejected", reason?}` | قرار الموافقة → `404` لو غير معلّق |

### مثال

```bash
# تقديم مهمة جاهزة للتشغيل
curl -X POST localhost:8787/api/tasks?run=1 \
  -H 'content-type: application/json' -d @task.json

# متابعة الحالة
curl localhost:8787/api/state | jq '.tasks[-1]'

# الموافقة على إجراء حساس
curl -X POST localhost:8787/api/approvals/apr-1 \
  -d '{"decision":"approved","reason":"reviewed"}'
```

## السجل الحي (SSE)

- كل حدث من `EventBus` يُبثّ كـ `event: ares` مع `id:` (معرّف المتابعة) و`data:` JSON.
- الاتصال الأول يُعيد تأريخ المخزن (`after`) ثم يتبع المباشر — لا حدث يضيع بين إeload الصفحة والاتصال.
- heartbeat `: ping` كل 15 ثانية يمنع قطع الاتصال بالوسيط.

## الأمان العملياتي

- كل مسارات الثابتة محصورة داخل `public/` (رفض `..` بـ 403).
- حد حجم جسم الطلب 1MB.
- لا تخزين بيانات اعتماد — الواجهة تعمل مع النظام نفسه فقط.
