# Connecting your study website to WhatsApp

The bot answers these in any chat it is in:

| WhatsApp message | What it calls on your site |
|---|---|
| `.timetable` / `.timetable mon` / `.timetable 2026-12-05` | `GET /timetable?day=…` |
| `.sessions` / `.sessions maths` | `GET /sessions?subject=…` |
| `.subjects` | `GET /subjects` |
| `.quiz` | `GET /quiz/today` |
| `.quiz answer 2` | `POST /quiz/answer` `{ "choice": "2" }` |
| `.study what is due tomorrow?` | `GET /ask?q=…` |

The bridge lives in `plugins/study.js`. It is off until you configure it:

```env
STUDY_ENABLED=true
STUDY_API_URL=https://your-study-site.com/api/study
STUDY_API_KEY=some-shared-secret      # optional; sent as x-api-key + Bearer
STUDY_TIMEOUT_MS=8000
STUDY_CACHE_MS=60000                  # cached per identical request
```

`STUDY_API_URL` is the **prefix** the paths above are appended to. You can also
point it at a single gateway instead: implement `/ask` only (`?q=`) and let the
other routes 404 — the bridge will report the HTTP error in WhatsApp.

## What the bot accepts back

Any of these shapes renders fine, so you do not need a strict schema:

```json
{ "text": "Monday: Maths 09:00, Physics 11:00" }
```

```json
{ "items": ["Maths 09:00", "Physics 11:00"] }
```

```json
{
  "days": {
    "monday": [{ "subject": "Maths", "time": "09:00", "room": "B2" }],
    "tuesday": [{ "subject": "Physics", "time": "11:00" }]
  }
}
```

```json
{
  "items": [
    { "subject": "Maths", "topic": "Quadratics", "due": "2026-12-03" },
    { "subject": "Physics", "topic": "Optics", "due": "2026-12-04" }
  ]
}
```

A bare array (`[ ... ]`), a plain string, and `{ "reply" }`, `{ "message" }` or
`{ "answer" }` are accepted too. Objects are flattened to `key: value` lines.

## Example server (Express)

```js
router.get('/timetable', async (req, res) => {
  if (!checkKey(req)) return res.status(401).json({ error: 'unauthorized' });
  const day = String(req.query.day || 'today').toLowerCase();
  const entries = await db.timetableFor(day); // your own data access
  res.json({
    items: entries.map(e => ({ subject: e.subject, time: e.time, room: e.room }))
  });
});

router.get('/quiz/today', async (req, res) => {
  const quiz = await db.quizOfTheDay();
  res.json({
    text: `*${quiz.question}*\n\n${quiz.options.map((o, i) => `${i + 1}. ${o}`).join('\n')}\n\nAnswer with: .quiz answer <number>`,
    quizId: quiz.id
  });
});
```

`checkKey` should compare `req.headers['x-api-key']` with the same
`STUDY_API_KEY` you put in `.env`.

If your site is a Next.js app, put those handlers in
`app/api/study/[...path]/route.ts` (Node runtime) and set
`STUDY_API_URL=https://your-site.com/api/study`.

## Security notes

- Prefer HTTPS and put the bot and site on the same private network if you can.
- If your site requires a real login, mint a **read-only** token for the bot
  rather than reusing your own account password.
- The bridge only answers messages that match its command words; everything else
  still goes to `main.js` untouched.
