/**
 * The AI editor: an agent loop that runs in the browser with the user's own API key. The model looks at an
 * overview of the clip, zooms in with tools (frames, music detail), tries edits and checks how video moments
 * land on beats, may ask the user a question, and finishes with a plan that melostem then renders.
 * Only numbers and a few still frames are sent, never audio.
 */
import Anthropic from '@anthropic-ai/sdk';
import { overview } from './analysis';
import { offsetRange, report, topMotion, userPlan, validate, type Clip, type Plan } from './plan';
import type { FrameGrabber } from './video';

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;
type Tool = Anthropic.Beta.Messages.BetaTool;
type Blocks = Anthropic.Beta.Messages.BetaContentBlockParam[];

const MODEL = 'claude-opus-5-5';
const MAX_ROUNDS = 8;

const SYSTEM = `You are melostem's video editor. The user filmed or picked a video and recorded it with music playing live. melostem kept the music separated into four instruments (drums, bass, other, vocals) from up to 3 seconds before the recording started to 3 seconds after it ended, so you can shift the music against the picture, trim, and switch instruments.

All times are seconds on the recording's timeline: 0 is the first recorded frame, R is the end. Music times outside 0..R are the captured lead-in and tail.

An edit ("plan") has:
- offset: seconds the music is moved against the picture. +0.4 means a beat that was recorded at video time 5.4 is now heard at 5.0. Keep it small unless there's a clear reason.
- trim_start / trim_end: seconds cut from the start / end of the video.
- switches: instrument changes over video time, e.g. [{"at":0,"vocals":true,"drums":true,"bass":true,"other":true},{"at":7.2,"vocals":false}]. Instruments not mentioned keep their state. Start from the user's own switches unless their goal or the video clearly calls for something else.
- music_cuts: stretches of MUSIC time to skip, e.g. [[3.1, 18.4]]. Use them to remove an advert that played in the middle of the song, a dropout or glitch, or any part that doesn't belong. The music after a cut follows on with a short crossfade; the video is not cut. Cutting music uses up music from the tail, so check music_runs_out in try_edit and trim the end or fade out if needed. Place cut edges on beats where you can so the join stays in rhythm.
- effects: {"reverb":0..1, "lofi":0..1, "fade_in":seconds, "fade_out":seconds}. reverb adds a room/hall (0.2 subtle, 0.5 dreamy, 0.8 huge). lofi makes it muffled, crunchy and warm with vinyl crackle (0.3 light, 0.6 classic lo-fi, 0.9 heavy). Only use reverb or lofi when the user's goal asks for that kind of sound or you have asked them. Fades make the start and end smooth: use a short fade_in (0.1–0.5 s) unless the video starts exactly on a strong beat, and a fade_out (0.5–2 s) unless it ends on a hit.

What makes a good edit: strong moments in the video (hard cuts, the biggest movements) land on strong beats; the video starts and ends at musically natural points (on a beat, not in the middle of a sung word) with smooth fades; no adverts, dropouts or glitches are heard; vocals don't fight with people talking in the video; nothing feels random. The user's goal, if given, comes first.

Spotting problems: the overview lists dropouts (short silences in the middle of the music) and sudden_changes (the sound changes character abruptly, which is how an advert starting or ending usually looks: different tempo, instruments and loudness, often a talking voice). Check suspicious stretches with get_music before cutting, and cut from where the song stops to where it resumes.

How to work: read the overview, look closer only where it matters (get_frames, get_music), use try_edit to check how moments line up with beats (off_by_ms near 0 is good; within about 40 ms looks in sync), refine, then call finish. Use ask_user only for a real matter of taste, at most once. Be efficient: aim to finish within 5 tool rounds. In finish, write the summary for a non-technical user in one or two plain sentences.`;

const TOOLS: Tool[] = [
  {
    name: 'get_frames',
    description: 'Still frames of the video between two recording times (inclusive), evenly spaced. Use to find exact moments (a jump, a cut, someone talking).',
    input_schema: { type: 'object', properties: { start: { type: 'number' }, end: { type: 'number' }, count: { type: 'integer', description: 'How many frames, 1 to 8.' } }, required: ['start', 'end', 'count'], additionalProperties: false },
    strict: true,
  },
  {
    name: 'get_music',
    description: 'Detailed music measurements between two music times (at most 6 s apart): loudness per instrument every 0.1 s, beats with strength, and where the voice sings.',
    input_schema: { type: 'object', properties: { start: { type: 'number' }, end: { type: 'number' } }, required: ['start', 'end'], additionalProperties: false },
    strict: true,
  },
  {
    name: 'try_edit',
    description: 'Checks an edit without rendering it: final length, which video moments land on which beats (off_by_ms), when singing is heard, where music cuts join, dropouts still heard, whether the music runs out, instruments and effects. Returns notes if anything had to be clamped.',
    input_schema: planSchema(),
  },
  {
    name: 'ask_user',
    description: 'Ask the user one short question about a matter of taste, optionally with up to 3 answers to pick from. Returns their answer.',
    input_schema: { type: 'object', properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } }, required: ['question'], additionalProperties: false },
  },
  {
    name: 'finish',
    description: 'Hand over the final edit with a one or two sentence summary for the user.',
    input_schema: { type: 'object', properties: { plan: planSchema(), summary: { type: 'string' } }, required: ['plan', 'summary'], additionalProperties: false },
  },
];

function planSchema(): Tool['input_schema'] {
  const sw = { type: 'object', properties: { at: { type: 'number' }, vocals: { type: 'boolean' }, drums: { type: 'boolean' }, bass: { type: 'boolean' }, other: { type: 'boolean' } }, required: ['at'], additionalProperties: false };
  const fx = { type: 'object', properties: { reverb: { type: 'number' }, lofi: { type: 'number' }, fade_in: { type: 'number' }, fade_out: { type: 'number' } }, required: ['reverb', 'lofi', 'fade_in', 'fade_out'], additionalProperties: false };
  const cuts = { type: 'array', description: 'Music-time stretches to skip, each [start, end].', items: { type: 'array', items: { type: 'number' } } };
  return { type: 'object', properties: { offset: { type: 'number' }, trim_start: { type: 'number' }, trim_end: { type: 'number' }, switches: { type: 'array', items: sw }, music_cuts: cuts, effects: fx }, required: ['offset', 'trim_start', 'trim_end', 'switches', 'music_cuts', 'effects'], additionalProperties: false };
}

export interface AgentIO {
  step: (text: string) => void;
  ask: (question: string, options: string[]) => Promise<string>;
  signal: AbortSignal;
}

export interface AgentResult { plan: Plan; summary: string; rounds: number }

export async function runAgent(apiKey: string, clip: Clip, frames: FrameGrabber, goal: string, io: AgentIO): Promise<AgentResult> {
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 });
  const messages: MessageParam[] = [{ role: 'user', content: await firstMessage(clip, frames, goal) }];
  let lastPlan: Plan | null = null;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    if (round === MAX_ROUNDS) messages.push({ role: 'user', content: 'This is the last round: call finish now with your best plan.' });
    io.step(round === 1 ? 'Looking at your video and the music…' : 'Thinking…');
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium' },
      system: SYSTEM,
      tools: TOOLS,
      messages,
    }, { signal: io.signal });

    if (res.stop_reason === 'refusal') throw new Error('The AI declined this request.');
    messages.push({ role: 'assistant', content: res.content }); // passed back unchanged, thinking blocks included

    const uses = res.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === 'tool_use');
    if (!uses.length) {
      if (res.stop_reason === 'max_tokens') throw new Error('The AI ran out of room before finishing.');
      messages.push({ role: 'user', content: 'Please call finish with your plan.' });
      continue;
    }
    const results: ToolResult[] = [];
    for (const u of uses) {
      const input = u.input as Record<string, unknown>;
      if (u.name === 'finish') {
        const { plan } = validate(clip, (input.plan ?? {}) as Partial<Plan>);
        return { plan, summary: String(input.summary ?? ''), rounds: round };
      }
      try {
        results.push({ type: 'tool_result', tool_use_id: u.id, content: await runTool(u.name, input) });
      } catch (e) {
        results.push({ type: 'tool_result', tool_use_id: u.id, content: (e as Error).message, is_error: true });
      }
    }
    messages.push({ role: 'user', content: results });
  }
  return { plan: lastPlan ?? userPlan(clip), summary: 'The AI did not settle on an edit in time, so this is its last try.', rounds: MAX_ROUNDS };

  async function runTool(name: string, input: Record<string, unknown>): Promise<ToolResult['content']> {
    const n = (k: string) => Number(input[k]);
    switch (name) {
      case 'get_frames': {
        const a = n('start'), b = Math.max(a, n('end')), k = Math.max(1, Math.min(8, Math.round(n('count')) || 1));
        io.step(`Looking closely at ${a.toFixed(1)}–${b.toFixed(1)} s of the video`);
        const out: Exclude<ToolResult['content'], string | undefined> = [];
        for (let i = 0; i < k; i++) {
          const t = k === 1 ? a : a + ((b - a) * i) / (k - 1);
          out.push({ type: 'text', text: `t=${t.toFixed(2)}` });
          out.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await frames.grab(t, 384) } });
        }
        return out;
      }
      case 'get_music': {
        const a = n('start'), b = Math.min(a + 6, Math.max(a, n('end')));
        io.step(`Listening closely to ${a.toFixed(1)}–${b.toFixed(1)} s of the music`);
        return JSON.stringify(overview(clip.analysis, a, b, 0.1));
      }
      case 'try_edit': {
        const { plan, notes } = validate(clip, input as Partial<Plan>);
        lastPlan = plan;
        io.step(describe(plan));
        return JSON.stringify({ notes, plan, result: report(clip, plan) });
      }
      case 'ask_user': {
        const opts = Array.isArray(input.options) ? (input.options as unknown[]).map(String).slice(0, 3) : [];
        io.step('Asking you a question');
        return await io.ask(String(input.question ?? ''), opts);
      }
      default: throw new Error(`Unknown tool ${name}`);
    }
  }
}

async function firstMessage(c: Clip, frames: FrameGrabber, goal: string): Promise<Blocks> {
  const facts = {
    recording_length_R: Math.round(c.R * 1000) / 1000,
    music_captured_from: -Math.round(c.music.pre * 1000) / 1000,
    music_captured_to: Math.round((c.R + c.music.post) * 1000) / 1000,
    allowed_offset_with_no_trims: offsetRange(c, { trim_start: 0, trim_end: 0 }),
    user_switches_while_recording: userPlan(c).switches,
    video_hard_cuts: c.cuts,
    video_biggest_movements: topMotion(c, 6),
    music: overview(c.analysis, -c.music.pre, c.R + c.music.post, 0.5),
    as_recorded: report(c, userPlan(c)),
  };
  const k = Math.max(2, Math.min(8, Math.ceil(c.R / 2)));
  const content: Blocks = [
    { type: 'text', text: `The user's goal: ${goal.trim() || '(none given: make it feel tight and intentional)'}\n\nClip facts:\n${JSON.stringify(facts)}\n\nOverview frames:` },
  ];
  for (let i = 0; i < k; i++) {
    const t = (c.R * (i + 0.5)) / k;
    content.push({ type: 'text', text: `t=${t.toFixed(2)}` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await frames.grab(t, 384) } });
  }
  return content;
}

/** One line for the progress log, in plain words. */
function describe(p: Plan): string {
  const bits = [`music ${p.offset >= 0 ? '+' : ''}${p.offset.toFixed(2)} s`];
  if (p.trim_start || p.trim_end) bits.push(`trim ${p.trim_start.toFixed(1)} s / ${p.trim_end.toFixed(1)} s`);
  if (p.music_cuts.length) bits.push(`${p.music_cuts.length} music cut${p.music_cuts.length > 1 ? 's' : ''}`);
  if (p.effects.reverb) bits.push(`reverb ${Math.round(p.effects.reverb * 100)}%`);
  if (p.effects.lofi) bits.push(`lo-fi ${Math.round(p.effects.lofi * 100)}%`);
  if (p.effects.fade_in || p.effects.fade_out) bits.push(`fades ${p.effects.fade_in.toFixed(1)} s / ${p.effects.fade_out.toFixed(1)} s`);
  return `Trying an edit: ${bits.join(', ')}`;
}
