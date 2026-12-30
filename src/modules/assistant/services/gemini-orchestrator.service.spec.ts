import { GeminiOrchestratorService } from './gemini-orchestrator.service';

const service = new GeminiOrchestratorService({} as never, {} as never, {} as never, {} as never);
const ask = () => service.callGeminiVoiceIntent('text', '2026-12-10', [], 'key');

const reply = (intent: string) => ({
  ok: true,
  json: async () => ({
    candidates: [{ content: { parts: [{ text: JSON.stringify({ intent }) }] } }],
  }),
});
/** A call that never answers, but stops when it is aborted. */
const hang = (init: { signal: AbortSignal }) =>
  new Promise((_, reject) =>
    init.signal.addEventListener('abort', () => reject(new Error('aborted'))),
  );

describe('Gemini model race', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;
  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as never;
    jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
  });

  it('asks only one model when it answers in time', async () => {
    fetchMock.mockResolvedValue(reply('expense'));
    expect(await ask()).toEqual({ intent: 'expense' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('moves on at once when the first model fails', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429 }).mockResolvedValue(reply('task'));
    expect(await ask()).toEqual({ intent: 'task' });
  });

  it('asks a backup when the first model is slow, then stops the slow call', async () => {
    jest.useFakeTimers();
    let slow: AbortSignal | undefined;
    fetchMock
      .mockImplementationOnce((_url, init) => {
        slow = init.signal;
        return hang(init);
      })
      .mockResolvedValue(reply('bill'));
    const result = ask();
    await jest.advanceTimersByTimeAsync(2_500);
    expect(await result).toEqual({ intent: 'bill' });
    expect(slow?.aborted).toBe(true);
  });

  it('returns null when every model fails', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503 });
    expect(await ask()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
