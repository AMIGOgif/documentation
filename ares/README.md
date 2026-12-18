# ARES AI — Autonomous Research and Engineering System

نظام ذكاء اصطناعي متعدد الوكلاء (Multi-Agent System) يستلم مهمة كبيرة، يقسّمها إلى DAG من العقابيل، ينفّذها عبر خمسة وكلاء مستقلين بصلاحيات محددة، يراجع النتائج ويوافق عليها أو يرفضها، ويُسلّم تقريراً 最终ياً موثّقاً مبنياً على بيانات تنفيذ حقيقية.

> **المبدأ الحاكم:** لا يُعلَن نجاح أي مهمة إلا إذا نُفِّذت الاختبارات فعلياً ومرّت النتائج على بوابة التحقق. لا بيانات وهمية، لا نجاحات مُفبرَكة.

## الميزات مقابل المتطلبات

| # | المتطلب | التنفيذ |
|---|---------|---------|
| 1 | 5 وكلاء مستقلون بصلاحيات محددة | `src/agents/roles.ts` + `src/core/permissions.ts` |
| 2 | نظام مركزي لتوزيع المهام والأولويات | `src/system.ts` (Orchestrator) + `src/core/scheduler.ts` |
| 3 | تبادل نتائج ومناقشة أخطاء | صندوق بريد الوكلاء `src/agents/base.ts` (رسائل bug/review/info) |
| 4 | ذاكرة المشروع للقرارات والنتائج | `src/core/memory.ts` (JSON + بحث TF-IDF) |
| 5 | Dashboard احترافي للمراقبة | `src/server/` + `src/server/public/` |
| 6 | سجل مباشر لكل العمليات | ناقل الأحداث `src/core/events.ts` + SSE |
| 7 | اختبار وتصحيح أكواد تلقائي | `src/core/testing.ts` + حلقة test→fix→retest |
| 8 | تحقق من صحة النتائج قبل الاعتماد | `src/core/validation.ts` + هيئة المراجع |
| 9 | مهام معقدة بعشرات الخطوات | DAG ديناميكي + توسيع من المعماري |
| 10 | إيقاف ومراجعة قبل الإجراءات الحساسة | `src/core/approvals.ts` (fail-closed) + زر Stop |

## التشغيل السريع

```bash
cd ares
npm install
npm run build

# اختبار كل المكونات (114 اختباراً حقيقياً)
npm test

# تشغيل تجربة كاملة (مكتبة رياضية + اختبارات فعلية + تقرير)
npm run demo

# تشغيل لوحة التحكم على http://localhost:8787
npm run dashboard
```

## واجهة سطر الأوامر

```bash
node dist/src/cli.js dashboard --port 8787        # لوحة المراقبة
node dist/src/cli.js demo                          # مهمة تجريبية كاملة
node dist/src/cli.js run path/to/task.json         # تنفيذ مهمة من ملف
node dist/src/cli.js memory --q "parser"           # بحث في ذاكرة المشروع
node dist/src/cli.js help
```

## تشغيل مزوّد LLM حقيقي (اختياري)

النظام يعمل افتراضياً بمحرك القواعد المدمج (Deterministic). لتفعيل مزوّد LLM متوافق مع OpenAI:

```bash
export ARES_PROVIDER=openai
export ARES_API_KEY=sk-...
export ARES_BASE_URL=https://api.openai.com/v1   # أو أي endpoint متوافق
export ARES_MODEL=gpt-4o-mini
```

详见 `docs/PROVIDERS.md`.

## خريطة المشروع

```
ares/
├── src/
│   ├── system.ts            # المنسّق المركزي (Orchestrator)
│   ├── cli.ts               # واجهة سطر الأوامر
│   ├── index.ts             # السطح البرمجي العام للمكتبة
│   ├── core/
│   │   ├── events.ts        # ناقل الأحداث = السجل المباشر
│   │   ├── logger.ts        # تسجيل منظم
│   │   ├── memory.ts        # ذاكرة المشروع + بحث
│   │   ├── task.ts          # نماذج المهام/DAG + التوسعة الديناميكية
│   │   ├── scheduler.ts     # مجدول أولويات + منفّذ تبعيات
│   │   ├── permissions.ts   # نموذج صلاحيات الوكلاء
│   │   ├── approvals.ts     # بوابة الموافقة (fail-closed)
│   │   ├── testing.ts       # مختبر أكواد حقيقي (TAP)
│   │   ├── validation.ts    # خط أنابيب التحقق
│   │   ├── provider.ts      # واجهة التفكير (قواعد + OpenAI)
│   │   ├── tools.ts         # حدود الأدوات (fs/exec/…)
│   │   └── report.ts        # مُنشئ التقرير النهائي
│   ├── agents/
│   │   ├── base.ts          # أساس الوكيل + صندوق البريد
│   │   └── roles.ts         # الوكلاء الخمسة
│   └── server/
│       ├── http.ts          # REST + SSE
│       └── public/          # واجهة Dashboard (HTML/CSS/JS)
├── test/                    # 114 اختباراً (node:test)
│   └── fixtures/            # أجواء اختبار حقيقية
├── docs/                    # التوثيق التفصيلي
└── scripts/copy-assets.mjs
```

## التوثيق التفصيلي

| الملف | المحتوى |
|-------|---------|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | المعمارية وتدفق التنفيذ |
| [docs/AGENTS.md](docs/AGENTS.md) | الوكلاء الخمسة وصلاحياتهم |
| [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md) | المهام وDAG وحلقة الإصلاح والإيقاف |
| [docs/PROVIDERS.md](docs/PROVIDERS.md) | مزوّد التفكير والتبديل |
| [docs/VALIDATION.md](docs/VALIDATION.md) | التحقق والموافقات |
| [docs/DASHBOARD.md](docs/DASHBOARD.md) | اللوحة و API |
| [docs/TESTING.md](docs/TESTING.md) | استراتيجية الاختبار |

## التراخيص

مشروع تجريبي تعليمي/مهني ضمن مستودع التوثيق الحالي.
