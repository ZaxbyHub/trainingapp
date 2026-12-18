import { useEffect, useRef, useState } from 'react';
import { useDesktopSession } from '../lib/desktop-session';
import { DESKTOP_FIRST_BYTE_TIMEOUT_MS, SSEStreamConsumer } from '../lib/api/streaming';
import { registerClearHandler } from '../lib/session/session-clear';
import { Button, Icon } from '../ui';
import './medical-training.css';

type Turn = { role: 'user' | 'assistant'; content: string; sources?: string[] };

export function MedicalTrainingPage({ onExit }: { onExit: () => void }) {
  const { session } = useDesktopSession();
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [retrieval, setRetrieval] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [error, setError] = useState('');
  const active = useRef<string | null>(null);
  const stream = useRef<SSEStreamConsumer | null>(null);
  const controller = useRef<AbortController | null>(null);
  const scroll = useRef<HTMLDivElement>(null);

  useEffect(() => registerClearHandler({
    isBusy: () => loading || stream.current !== null,
    onClear: onExit,
  }), [loading, onExit]);

  useEffect(() => {
    const close = () => {
      controller.current?.abort();
      const current = stream.current;
      stream.current = null;
      void current?.stop();
      const id = active.current;
      active.current = null;
      if (id && session) void fetch(session.baseUrl + '/medical/session', {
        method: 'POST', keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-Desktop-Token': session.token },
        body: JSON.stringify({ action: 'end', session: id }),
      }).catch(() => {});
    };
    window.addEventListener('pagehide', close);
    return () => { window.removeEventListener('pagehide', close); close(); };
  }, [session]);

  useEffect(() => {
    const el = scroll.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [answer, turns]);

  async function agree() {
    if (!session || loading) return;
    const request = new AbortController();
    controller.current = request;
    setLoading(true);
    setError('');
    try {
      const response = await fetch(session.baseUrl + '/medical/session', {
        method: 'POST', signal: request.signal,
        headers: { 'Content-Type': 'application/json', 'X-Desktop-Token': session.token },
        body: JSON.stringify({ action: 'start', agreed: true }),
      });
      const result = await response.json();
      if (request.signal.aborted) return;
      if (!response.ok || !result.session) {
        setError(result.detail || 'Unable to start Medical Training.');
        return;
      }
      active.current = result.session;
      setReady(true);
    } catch {
      if (!request.signal.aborted) setError('Could not reach the local desktop engine. Try again.');
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }

  function stop() {
    const current = stream.current;
    stream.current = null;
    void current?.stop();
    setAnswer(null);
  }

  function send() {
    const question = draft.trim();
    if (!question || !session || !active.current || stream.current) return;
    setError('');
    const consumer = new SSEStreamConsumer(session.baseUrl + '/medical/stream', {
      question, retrieval, session: active.current,
      history: turns.slice(-12).map(({role, content}) => ({role, content})),
    }, session.token, 'X-Desktop-Token', DESKTOP_FIRST_BYTE_TIMEOUT_MS);
    stream.current = consumer;
    setAnswer('');
    let text = '';
    consumer.onToken(token => {
      if (stream.current !== consumer) return;
      text += token;
      setAnswer(text);
    });
    consumer.onDone(event => {
      if (stream.current !== consumer) return;
      stream.current = null;
      setAnswer(null);
      if (event.safety) {
        setError('For training only. Do not enter real patient information or request clinical decisions. Use a fictional exercise instead.');
        setDraft('');
        return;
      }
      if (!text.trim()) { setError('No response received. Try again.'); return; }
      setTurns(prev => [...prev, {role: 'user', content: question},
        {role: 'assistant', content: text, sources: retrieval ? (event.citations?.map(c => c.source) ?? event.sources) : []}]);
      setDraft('');
    });
    consumer.onError(() => {
      if (stream.current !== consumer) return;
      stop();
      setError('MedGemma could not complete this answer. Check available memory or reopen Medical Training.');
    });
    void consumer.start();
  }

  return <section className="med-study" aria-labelledby="medical-title">
    <header>
      <div><small>MedGemma 2 E4B · Local model</small><h1 id="medical-title">Medical Training</h1></div>
      <Button variant="secondary" onClick={onExit}>{ready ? 'End session' : 'Back to chat'}</Button>
    </header>
    {!ready ? <div className="med-study__scroll">
      <article className="med-study__agreement">
        <Icon name="book-open" size={32} />
        <h2>For education and simulation only</h2>
        <p>Use fictional scenarios to study medical concepts. MedGemma can give incorrect or incomplete answers, even when it sounds confident.</p>
        <ul>
          <li>Do not use this chat to diagnose, treat, triage or make decisions about real patients.</li>
          <li>Never enter patient identifiers, personal health information or real patient records.</li>
          <li>For a real medical concern, consult a qualified clinician. For an emergency, contact emergency services.</li>
        </ul>
        <p>Starting a session replaces the current local model. Document search starts off. After 15 minutes without a request, reopen Medical Training and agree again. Messages stay in this tab and are cleared when you leave.</p>
        {error && <p role="alert">{error}</p>}
        <Button variant="primary" disabled={!session} loading={loading} onClick={agree}>
          {loading ? 'Loading MedGemma…' : 'I agree and understand'}
        </Button>
      </article>
    </div> : <>
      <div className="med-study__notice">Training only · No real patients or identifiable health information</div>
      <div className="med-study__controls">
        <label><input type="checkbox" checked={retrieval} disabled={answer !== null}
          onChange={e => { setRetrieval(e.target.checked); setTurns([]); setError(''); }} /> Search indexed documents</label>
        <small>Includes local uploads and packs. Changing search clears this conversation.</small>
      </div>
      <div ref={scroll} className="med-study__scroll">
        <div className="med-study__thread" role="log" aria-label="Medical training conversation">
          {turns.length === 0 && answer === null && <><h2>What would you like to study?</h2>
            <p>{retrieval ? 'Search is on. Check any cited documents before relying on an answer.' : 'Document search is off. Answers come from MedGemma’s training.'}</p>
            <Button variant="secondary" onClick={() => setDraft('Quiz me on the four chambers of the heart.')}>Practice cardiac anatomy</Button></>}
          {turns.map((turn, i) => <article key={i}>
            <strong>{turn.role === 'user' ? 'You' : 'MedGemma'}</strong>
            <p>{turn.content}</p>
            {turn.sources?.map((source, j) => <small key={j}>[{j + 1}] {source.split(/[\\/]/).pop()}</small>)}
          </article>)}
          {answer !== null && <article><strong>MedGemma</strong><p>{answer || 'Thinking…'}</p></article>}
          {error && <p role="alert">{error}</p>}
        </div>
      </div>
      <form onSubmit={e => { e.preventDefault(); send(); }}>
        <textarea aria-label="Medical training question" placeholder="Ask about a medical concept or fictional case…"
          value={draft} rows={2} maxLength={2000} disabled={answer !== null}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
          }} />
        {answer === null ? <Button type="submit" variant="primary" disabled={!draft.trim()}>Send</Button>
          : <Button type="button" variant="secondary" onClick={stop}>Stop</Button>}
      </form>
    </>}
  </section>;
}
