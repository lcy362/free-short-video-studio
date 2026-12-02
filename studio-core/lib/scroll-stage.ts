/**
 * 阶段切换后把工作区拉回视口。
 * 分镜完成、开始出片这类切换会拆掉上方大块表单，窗口滚动位置不变时
 * 视线会落在工作台下面的介绍文案上。固定顶栏约 4rem，元素需自带 scroll-mt。
 */
export function scrollStageIntoView(node: HTMLElement | null): void {
  if (!node || typeof window === 'undefined') return;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
}
