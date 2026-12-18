# مزوّدات التفكير (ReasoningProvider)

ARES يفصل **التنسيق** (دائماً حقيقي و Deterministic) عن **التفكير** (قابل للتبديل عبر واجهة واحدة):

```ts
interface ReasoningProvider {
  name: string;
  plan(input):   Promise<{ steps: StepSpec[]; rationale: string }>;
  generate(input): Promise<{ files: GeneratedFile[]; notes: string; method: string }>;
  fix(input):    Promise<{ files: GeneratedFile[]; explanation: string; applied: boolean }>;
  review(input): Promise<{ approved: boolean; notes: string }>;
}
```

## 1. `RuleBasedProvider` — المحرك المدمج (الافتراضي)

**ليس نموذجاً لغوياً ولا يدّعي ذلك.** يعمل بخوارزميات حقيقية موثّقة:

### plan
- خطوات صريحة موجودة → تُبقَى (والأجذور تُربط بالـ plan) + تُضاف بوابات الجودة المفقودة فقط (test → report → review).
- بدون خطوات → تفكيك الوصف: العناصر المرقمة/النقطية (`- …`, `1. …`) تصبح `implement`؛ وإلا جملة توكيدية واحدة.
- استخراج حقيقي: سطر `test command: …` أو أمر داخل \`\` `node --test…` \`\` يُسند لخطوة الاختبار.
- كتل \`\`\`json في الوصف تُحلَّل وتُرفَق (spec → `payload.spec`، files → `payload.files`) بأول خطوة تنفيذ بلا حمولة.
- حد افتراضي 40 عنصراً (قابل للضبط) — يدعم "عشرات الخطوات".

### generate
1. `payload.files` → نسخ حرفي مُتحقَّق منه.
2. `payload.spec` → **تجميع حقيقي**: تعبيرات `returns` تُحوَّل إلى `return (expr);` داخل دوال، `body` يُدرج كما هو، وأي شيء آخر → `throw new Error("not implemented: …")` (صدق: ليس جاهزاً).
   - **تقييد أمان التعبيرات**: حروف مسموحة فقط؛ ممنوع `process/require/module/eval/Function/constructor/…`؛ الاستدعاءات: دوال المواصفة/المعاملات أو طرق معيارية مُدرجة (`reduce`, `toUpperCase`, `slice`, `Math.max`, …) — المخالف يُرفض بـ `ProviderError`.
3. لا شيء من هذا → **يرفض** — لا ملفات مُختلقة.

### fix (قواعد خطأ → إصلاح)
| القاعدة | المُشغِّل |
|---------|-----------|
| R1 | "not implemented" + توجد مواصفة → تجميع فعلي |
| R2 | `ReferenceError: X is not defined` + مرشح قريب (مسافة ≤2/حالة) → إعادة تسمية |
| R3a | `module is not defined` → تحويل ESM→CJS |
| R3b | `X is not a function` + X معرَّف غير مُصدَّر → تصدير |
| R4 | `SyntaxError` → محاذاة أقواس بموضع صحيح |
| — | لا تطبيق → `applied:false` + التفسير (لا إصلاح وهمي) |

كل رقعة تمرّ بـ **`node --check` حقيقي** قبل القبول.

### review
`approved` فقط إذا ملخص التحقق يبدأ بـ approved **و** ملخص الاختبار لا يحتوي فشلاً — صياغة فقط، الحكم مبني على بيانات حقيقية.

## 2. `OpenAIProvider` — عميل HTTP حقيقي

يعمل مع أي endpoint متوافق مع `POST /v1/chat/completions`:

```bash
ARES_PROVIDER=openai
ARES_API_KEY=sk-...
ARES_BASE_URL=https://api.openai.com/v1    # أو localhost/v1 أو مزوّد بديل
ARES_MODEL=gpt-4o-mini
```

- إعدادات: `temperature=0.2`، مهلة 60s، إعادة محاولة 2× (backoff) على 429/5xx فقط — أخطاء 4xx تفشل فوراً بدون "عاصفة إعادة".
- المخرجات JSON تُستخرج من كتل ```json أو من أول `{…}`؛ غياب JSON = `ProviderError` صريح.
- **مُختبَر فعلياً** ضد خادم HTTP محلي في `test/provider.test.ts` (جولات plan/generate/fix/review + مسارات الأخطاء).

## الاختيار والتوليد

```ts
createProvider()                        // rule-based (افتراضي)
createProvider({ provider: "openai", apiKey, baseUrl, model })
```
عند `ARES_PROVIDER=openai` بلا مفتاح → يرمي خطأ عند الإقلاع (لا صمت مُخادِع).

## أيّهما تختار؟

| السيناريو | الموصى |
|----------|--------|
| بنية/اختبار/تحقق/تنسيق (دائم) | كلاهما — هذه طبقات النظام نفسها |
| مهمة بمواصفات JSON أو ملفات جاهزة | المدمج كافٍ وسريع وقابل للتكرار |
| كتابة كود معمّى من وصف حر | أضف مفتاح LLM |
| إصلاح أخطاء عامة خارج القواعد الخمس | أضف مفتاح LLM |
| بيئة معزولة/بدون إنترنت/تكلفة صفر | المدمج |
