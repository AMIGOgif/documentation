# التشغيل واللوحة

## CLI

```bash
cd ares && npm install && npm run build

node dist/src/cli.js demo                          # مهمة تجريبية كاملة
node dist/src/cli.js run task.json                 # تنفيذ مهمة من ملف
node dist/src/cli.js dashboard --port 8787         # لوحة المراقبة
node dist/src/cli.js memory --q "حلقة الإصلاح"     # بحث في الذاكرة
node dist/src/cli.js help
```

رمز الخروج: `0` معتمدة · `1` مرفوضة/فاشلة · `2` خطأ استخدام.

## Dashboard

`npm run dashboard` → `http://localhost:8787`

- **Agents:** 5 بطاقات (الحالة، الخطوة الحالية، الرسائل، القدرات).
- **Tasks:** قائمة بشريط تقدم + تفصيل الـ DAG (حالة كل خطوة، تبعيات، محاولات، وكيل، نتيجة/خطأ، جولات الإصلاح، الحكم).
- **Live Log:** كل الأحداث عبر SSE مع فلاتر مستوى/نص وautoscroll.
- **Approval Gate:** بطاقات المعلّق بخطر Approve/Reject + سجل.
- **Project Memory:** بحث فوري في القرارات والنتائج.
- **أزرار** New Task (نموذج JSON جاهز للتحميل) · **Stop** · **Resume**.

## API مختصر

```
GET  /api/state                    لقطة كاملة
GET  /api/stream?after=N           SSE للسجل الحي
GET  /api/memory?q=…               بحث الذاكرة
GET  /api/tasks/:id                تفصيل + verdict
POST /api/tasks?run=1              تقديم (وشغّل) مهمة
POST /api/tasks/:id/run            تشغيل مهمة مقُدَّمة
POST /api/system/stop|resume       إيقاف / استئناف
POST /api/approvals/:id            {decision: approved|rejected}
```

التفاصيل والنسب الكاملة في [`ares/docs/DASHBOARD.md`](https://github.com/AMIGOgif/documentation/tree/arena/1ef081ab-documentation/ares/docs).

## الاختبارات

```bash
cd ares && npm test     # 114 اختباراً: وحدات + تكامل كامل + خادم + سيناريوهات e2e
```

تشمل سيناريوهات إثبات صادقة: حلقة إصلاح حقيقية على كود مكسور، رفض المهام الفاشلة (`NOT APPROVED`)، موافقة/رفض الإجراءات الحساسة (fail-closed)، تفكيك مهمة إلى DAG ديناميكي، وإيقاف/استئناف.
