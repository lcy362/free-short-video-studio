'use client';

import { useLocale, useTranslations } from 'next-intl';
import { trackGetKeyClick } from '../lib/analytics';
import { COMMON_ERRORS_PATH, ISSUE_NEW_URL, errorAnchor } from '../lib/submit-errors';

/** 失败态上的下一步：对症链接、常见报错说明，以及如何提 Issue。 */
export default function DemoErrorLinks({ code }: Readonly<{ code: string }>) {
  const t = useTranslations('demo');
  const locale = useLocale();
  const queue = /queue|polltimeout/i.test(code);
  // 单镜/图像产出 invalid_api_key，多镜编排产出 invalidApiKey，两种都要给领 Key 入口
  const key = /^invalid_?api_?key$/i.test(code);
  const guideHref = `/${locale}${COMMON_ERRORS_PATH}#${errorAnchor(code || 'upstream-error')}`;

  return (
    <div className="pt-1.5 space-y-1.5">
      <p className="text-xs flex flex-wrap gap-x-3 gap-y-1">
        {queue && (
          <a className="text-accent hover:text-ink underline underline-offset-2" href={`/${locale}/faq/jimeng`}>
            {t('helpLinks.queue')}
          </a>
        )}
        {key && (
          <a
            className="text-accent hover:text-ink underline underline-offset-2"
            href={`/${locale}/guides/api-key`}
            onClick={() => trackGetKeyClick({ from: 'error' })}
          >
            {t('helpLinks.key')}
          </a>
        )}
        <a className="text-accent hover:text-ink underline underline-offset-2" href={guideHref}>
          {t('helpLinks.commonErrors')}
        </a>
        <a className="text-accent hover:text-ink underline underline-offset-2" href={`/${locale}/faq/troubleshooting`}>
          {t('helpLinks.trouble')}
        </a>
      </p>
      <p className="text-xs text-danger/80 leading-relaxed">
        {t('helpLinks.issueHint')}{' '}
        <a
          className="text-accent hover:text-ink underline underline-offset-2"
          href={ISSUE_NEW_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('helpLinks.issue')}
        </a>
      </p>
    </div>
  );
}
