vi.mock('@/studio-core/lib/scroll-stage', () => ({ scrollStageIntoView: vi.fn() }));
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import VideoPanel from '@/studio-core/components/VideoPanel';
import ImagePanel from '@/studio-core/components/ImagePanel';
import LibraryPanel from '@/studio-core/components/LibraryPanel';
import ApiKeyPanel, { useApiKey } from '@/studio-core/ApiKeyPanel';
import { createLibraryItem, loadLibraryItems, updateLibraryItem } from '@/studio-core/lib/library-store';
vi.mock('next-intl', () => ({ useLocale: () => 'en', useMessages: () => ({}), useTranslations: () => (key: string, p?: {count?: number}) => p?.count ? `${key}:${p.count}` : key }));
const events: {event:string;gen_source?:string}[] = [];
const fn = vi.fn();
beforeEach(() => {
  localStorage.clear(); events.length = 0; fn.mockReset(); vi.useFakeTimers();
  vi.stubGlobal('fetch',fn); vi.stubGlobal('dataLayer',events);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); history.replaceState({},'', '/'); });
const click = async (name: string) => act(async () => { fireEvent.click(screen.getByText(name)); });
const fill = (value:string) => fireEvent.change(screen.getByRole('textbox'),{target:{value}});
const count = (event: string) => events.filter(e=>e.event===event).length;
function Keys() {
  return <ApiKeyPanel {...useApiKey()} domain="com" onDomainChange={() => {}} />;
}
it('blocks a rejected key before start and recovers once on replacement', async () => {
  fn.mockResolvedValueOnce(new Response('{}',{status:401})).mockResolvedValueOnce(Response.json({hard_limit_usd:0}));
  render(<><Keys/><VideoPanel apiKey="fake"/></>);
  const input = screen.getByLabelText('apiKey.label');
  fireEvent.change(input,{target:{value:'fake'}}); await click('keyCheck.save');
  fill('example'); await click('video.generate');
  expect(fn).toHaveBeenCalledOnce(); expect(loadLibraryItems()).toHaveLength(0); expect(count('demo_video_start')).toBe(0);
  fireEvent.change(input,{target:{value:'new-fake'}}); await click('keyCheck.save');
  expect(count('api_key_recovered')).toBe(1); expect(count('api_key_replaced')).toBe(1);
  await act(() => vi.advanceTimersByTimeAsync(900000)); expect(screen.getByText('keyCheck.unverified')).toBeInTheDocument();
});
it('times out even if the transport ignores abort',async()=>{
  fn.mockReturnValue(new Promise(()=>{}));render(<Keys/>);
  fireEvent.change(screen.getByLabelText('apiKey.label'),{target:{value:'fake'}});await click('keyCheck.save');
  await act(()=>vi.advanceTimersByTimeAsync(8000));expect(count('api_key_validation_error')).toBe(1);
});
it.each(['unmount','cancel','switch'])('does not resubmit after %s',async action=>{
  fn.mockResolvedValueOnce(new Response('{}',{status:503,headers:{'Retry-After':'80'}}));
  const view=render(<VideoPanel apiKey="fake"/>);fill('example');await click('video.generate');
  await act(()=>vi.advanceTimersByTimeAsync(79000));expect(fn).toHaveBeenCalledOnce();
  if(action==='cancel') await click('cancel');else if(action==='switch') view.rerender(<VideoPanel apiKey="other"/>);else view.unmount();
  await act(()=>vi.advanceTimersByTimeAsync(100000));expect(fn).toHaveBeenCalledOnce();expect(count('demo_video_error')).toBe(0);
});
it('does not count missing material or a missing id as a submission',async()=>{
  render(<VideoPanel apiKey="fake"/>);fill('example');await click('video.modeKeyframe');await click('video.generate');
  expect(events).toHaveLength(0); expect(loadLibraryItems()).toHaveLength(0);
  fn.mockResolvedValueOnce(Response.json({}));await click('video.modeText');await click('video.generate');
  expect(count('demo_video_error')).toBe(1);expect(count('demo_video_submitted')).toBe(0);
  fn.mockResolvedValueOnce(Response.json({id:'one'})).mockResolvedValueOnce(Response.json({status:'failed'}));await click('video.generate');
  expect(events.filter(e=>e.gen_source==='retry').map(e=>e.event)).toEqual(['demo_video_start','demo_video_submitted','demo_video_error']);
});
it('resumes only after hydration and drops a late poll after key change',async()=>{
  history.replaceState({},'', '/?tab=simple&video_id=old');let resolve!: (r:Response)=>void;
  fn.mockReturnValueOnce(new Promise<Response>(r=>{resolve=r}));const view=render(<VideoPanel apiKey=""/>);
  view.rerender(<VideoPanel apiKey="fake"/>);expect(events[0]).toMatchObject({event:'demo_video_start',gen_source:'resume'});
  view.rerender(<VideoPanel apiKey="next"/>);await act(async()=>resolve(Response.json({status:'failed'})));
  expect(count('demo_video_error')).toBe(0);expect(count('demo_video_submitted')).toBe(0);
});
it('only offers previous tasks and removes completed ones',()=>{
  const add=()=>createLibraryItem({kind:'simple',status:'running',title:'example',videoId:'old'});
  const item=add();render(<LibraryPanel/>);act(()=>{add()});
  expect(screen.getByText('keyCheck.waiting:1')).toBeInTheDocument();expect(screen.getByText('keyCheck.restore')).toHaveAttribute('target','_blank');
  act(()=>updateLibraryItem(item.id,{status:'completed'}));expect(screen.queryByText('keyCheck.restore')).toBeNull();
});
it('attributes a failed image and successful retry after voluntary queue handoff',async()=>{
  fn.mockResolvedValueOnce(new Response('{}',{status:403})).mockResolvedValueOnce(Response.json({data:[{url:'https://example.invalid/test'}]}));
  render(<ImagePanel apiKey="fake" fromQueue/>);fill('example');await click('image.generate');await click('image.generate');
  expect(count('demo_image_error')).toBe(1);expect(count('queue_to_image_success')).toBe(1);expect(count('first_image_success')).toBe(1);
});
