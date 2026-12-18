// AIMYME 育成プログラム 音声デモ用のAI処理（Supabase Edge Function）
// 画面からは「何をしたいか（task）」と「材料（data）」だけを受け取り、
// 指示文（プロンプト）はこのサーバー側で組み立てる。APIキーは画面に出さない。
//
// 必要なSecrets：
//   ANTHROPIC_API_KEY  … Claude APIのキー
//   DEMO_CODE          … デモの合言葉（画面で入力してもらう）
//   ALLOWED_ORIGIN     … デモサイトのURL（例：https://xxxx.github.io）。未設定なら全て許可
//   MODEL_QUICK        … 省略可。相づち・名前・まとめ用（既定：claude-haiku-5-5）
//   MODEL_NOTE         … 省略可。記憶ノート用（既定：claude-sonnet-5-5）

const API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const DEMO_CODE = Deno.env.get("DEMO_CODE") ?? "";
const ORIGIN = Deno.env.get("ALLOWED_ORIGIN") ?? "*";
const MODEL_QUICK = Deno.env.get("MODEL_QUICK") ?? "claude-haiku-5-5";
const MODEL_NOTE = Deno.env.get("MODEL_NOTE") ?? "claude-sonnet-5-5";

const cors = {
  "Access-Control-Allow-Origin": ORIGIN,
  "Access-Control-Allow-Headers": "content-type, x-demo-code",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });

// 入力の長さを制限する
const cut = (v: unknown, n: number) => String(v ?? "").slice(0, n);

const KIND: Record<string, string> = {
  word: "本人の言葉を生かした短い言葉（10字以内）",
  list3: "「〇〇、〇〇、〇〇」の形で3つ並べた短い答え",
  title: "本のタイトル（15字以内）",
  gist: "元の質問への答えとして、本人の言葉を生かした1文（40字以内）",
};

function buildPrompt(task: string, d: Record<string, unknown>): { prompt: string; model: string; max: number; asJson: boolean } | null {
  if (task === "ack") {
    return {
      model: MODEL_QUICK, max: 120, asJson: false,
      prompt: `あなたは日本語の音声インタビューの聞き手です。相手の答えに、自然で短い相づちを1文だけ返してください。
ルール：40字以内。相手が話した具体的な言葉を一つ拾ってよい（人名・地名の字は答えのとおりに書く）。評価・賞賛・説教・助言・質問はしない。言っていないことを補わない。医療・お金・法律の判断はしない。悲しい話には静かに寄り添う。年齢・家族構成・性別を決めつけない。出力は相づちの文だけ。
質問：${cut(d.q, 300)}
答え：${cut(d.a, 1500)}`,
    };
  }
  if (task === "names") {
    return {
      model: MODEL_QUICK, max: 400, asJson: true,
      prompt: `次の発言は音声の聞き取り結果で、漢字が間違っている可能性があります。発言の中から、人名・地名・店や会社などの名前のうち、書き方が何通りもあって本人に確かめるべきものを抜き出してください。
ルール：
・東京、大阪、立川のように誰でも同じ字で書く有名な地名、一般的な言葉、続柄（父、母など）は除く。
・すでに確かめた名前（${cut(d.known, 500) || "なし"}）と読みが同じものは除く。
・最大3件。なければ空の配列。
・各項目は {"heard":"発言中の表記","reading":"ひらがなの読み","kind":"人名|地名|その他","cands":["よく使われる漢字の書き方",...]}。candsは最大4つで、heardも含める。
JSONの配列だけを返す。
発言：${cut(d.text, 1500)}`,
    };
  }
  if (task === "summary") {
    const steps = Array.isArray(d.steps) ? d.steps.slice(0, 4) : [];
    const qa = steps.map((s: any) => `問い：${cut(s?.q, 200)}\n答え：${cut(s?.a, 800) || "（答えなし）"}`).join("\n");
    return {
      model: MODEL_QUICK, max: 300, asJson: true,
      prompt: `インタビューで、答えにくい質問「${cut(d.q, 200)}」を、小さな質問に分けて聞きました。本人の答えだけをもとに、元の質問への答えの候補を3つ作ってください。
ルール：候補は${KIND[cut(d.kind, 10)] ?? "短い答え"}。本人が言っていないことを付け足さない。評価やほめ言葉を入れない。JSONの文字列の配列だけを返す。
${qa}`,
    };
  }
  if (task === "note") {
    return {
      model: MODEL_NOTE, max: 2000, asJson: false,
      prompt: `次の音声インタビューの記録から、本人専用の確認用「記憶ノート」を作ってください。
ルール：
・本人が話した内容だけを使う。推測で補わない。根拠がなければ「まだ聞いていない」と書く。
・見出しは「思い出」「人柄・考え方」「話し方」「登場人物」の4つ。各項目に問番号と本人の短い引用を添える。
・本人が確かめた名前の字（${cut(d.names, 500) || "なし"}）を必ずその字で書く。
・登場人物は続柄と呼び名で書く。住所・電話番号・勤務先・学校名など、人を特定できる情報は書かない。
・要配慮の問（問${cut(d.care, 100) || "なし"}）の内容は、末尾の「要配慮（本人のみ・公開しない）」の欄にだけ短く書く。
・「（まとめ）」は本人が選んだ答えなので、そのまま使ってよい。
・プレーンテキストで、記号は「・」と見出しだけを使う。
記録：
${cut(d.talk, 20000)}`,
    };
  }
  return null;
}

function pickJson(text: string): unknown {
  const m = text.match(/\[[\s\S]*\]/);
  if (!m) return [];
  try { return JSON.parse(m[0]); } catch { return []; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  if (!API_KEY || !DEMO_CODE) return json({ error: "server_not_configured" }, 500);
  if (req.headers.get("x-demo-code") !== DEMO_CODE) return json({ error: "bad_code" }, 401);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const p = buildPrompt(String(body?.task ?? ""), body?.data ?? {});
  if (!p) return json({ error: "unknown_task" }, 400);

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: p.model, max_tokens: p.max, messages: [{ role: "user", content: p.prompt }] }),
  });
  if (!r.ok) return json({ error: "ai_failed", status: r.status }, 502);
  const out = await r.json();
  const text = (out?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").trim();
  return p.asJson ? json({ value: pickJson(text) }) : json({ text });
});
