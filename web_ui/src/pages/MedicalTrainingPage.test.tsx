import {afterEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import '@testing-library/jest-dom';
import {MedicalTrainingPage} from './MedicalTrainingPage';

vi.mock('../lib/desktop-session', () => {
  const session = {baseUrl: 'http://127.0.0.1:3123', token: 'test'};
  return {useDesktopSession: () => ({session})};
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('waits for agreement, isolates history and resets search and consent on re-entry', async () => {
  const fetcher = vi.fn(async (url: string, _options: RequestInit) => url.endsWith('/session')
    ? Response.json({session: 'sample'})
    : new Response('data: {"token":"Study answer"}\n\ndata: {"done":true,"sources":[],"context_length":0,"inference_time":1}\n\n',
      {headers: {'Content-Type': 'text/event-stream'}}));
  vi.stubGlobal('fetch', fetcher);
  const page = <MedicalTrainingPage onExit={vi.fn()} />;
  const view = render(page);
  expect(screen.getByText(/Do not use this chat/)).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('I agree and understand'));
  const box = await screen.findByRole('textbox');
  expect(fetcher.mock.calls[0]![1].method).toBe('POST');
  expect(JSON.parse(String(fetcher.mock.calls[0]![1].body))).toEqual({action: 'start', agreed: true});
  const search = screen.getByRole('checkbox');
  expect(search).not.toBeChecked();
  for (const retrieval of [false, true]) {
    if (retrieval) {
      fireEvent.click(search);
      expect(screen.queryByText('Study answer')).toBeNull();
    }
    fireEvent.change(box, {target: {value: 'Example'}});
    fireEvent.click(screen.getByText('Send'));
    expect(await screen.findByText('Study answer')).toBeVisible();
    const [url, init] = fetcher.mock.calls.at(-1)!;
    expect(url).toMatch(/medical\/stream$/);
    expect(JSON.parse(String(init.body))).toMatchObject({retrieval, history: [], session: 'sample'});
  }
  view.unmount();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'http://127.0.0.1:3123/medical/session',
    'http://127.0.0.1:3123/medical/stream',
    'http://127.0.0.1:3123/medical/stream',
    'http://127.0.0.1:3123/medical/session',
  ]);
  for (const [, init] of fetcher.mock.calls) {
    expect(new Headers(init.headers).get('X-Desktop-Token')).toBe('test');
  }
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1].body))).toEqual({action: 'end', session: 'sample'});
  render(page);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByText('I agree and understand'));
  expect(await screen.findByRole('checkbox')).not.toBeChecked();
});

it('keeps the composer locked when the medical model is missing', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({detail: 'Model missing'}, {status: 503})));
  render(<MedicalTrainingPage onExit={vi.fn()} />);
  fireEvent.click(screen.getByText('I agree and understand'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Model missing');
  expect(screen.queryByRole('textbox')).toBeNull();
});
