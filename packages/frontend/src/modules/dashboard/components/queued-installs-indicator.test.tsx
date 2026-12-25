import { render, screen } from '@testing-library/react';
import en from '@ci-hub/common/i18n/translations/en.json';
import enUS from '@ci-hub/common/i18n/translations/en-US.json';
import es from '@ci-hub/common/i18n/translations/es-ES.json';
import ja from '@ci-hub/common/i18n/translations/ja-JP.json';
import ko from '@ci-hub/common/i18n/translations/ko-KR.json';
import viVN from '@ci-hub/common/i18n/translations/vi-VN.json';
import zhCN from '@ci-hub/common/i18n/translations/zh-CN.json';
import zhTW from '@ci-hub/common/i18n/translations/zh-TW.json';
import i18next from 'i18next';
import { describe, expect, it, vi } from 'vitest';

import { withEnglish } from '@/lib/i18n/with-english';
import { QueuedInstallsIndicator } from './queued-installs-indicator';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => {
      if (key === 'INSTALL_QUEUE_WAITING_ONLY') return `${values?.count} installs waiting in queue`;
      if (key === 'INSTALL_QUEUE_ACTIVE_ONLY') return `Installing ${values?.name}`;
      if (key === 'INSTALL_QUEUE_WAITING_NAMES') return `Waiting: ${values?.names}`;
      return key;
    },
  }),
  Trans: ({ i18nKey, values }: { i18nKey: string; values?: Record<string, unknown> }) => (
    <span>
      {i18nKey}:{String(values?.activeName ?? '')}:{String(values?.count ?? '')}
    </span>
  ),
}));

describe('install queue wording', () => {
  it.each([
    ['en', en, '1 install waiting in queue', '2 installs waiting in queue'],
    ['en-US', enUS, '1 install waiting in queue', '2 installs waiting in queue'],
    ['es-ES', es, '1 instalación esperando en la cola', '2 instalaciones esperando en la cola'],
    ['ja-JP', ja, '1 件のインストールがキューで待機中', '2 件のインストールがキューで待機中'],
    ['ko-KR', ko, '설치 대기열에 1건 대기 중', '설치 대기열에 2건 대기 중'],
    ['vi-VN', viVN, '1 lượt cài đặt đang chờ trong hàng đợi', '2 lượt cài đặt đang chờ trong hàng đợi'],
    ['zh-CN', zhCN, '安装队列中有 1 个应用在等待', '安装队列中有 2 个应用在等待'],
    ['zh-TW', zhTW, '安裝佇列中有 1 個應用程式在等待', '安裝佇列中有 2 個應用程式在等待'],
  ])('counts one and two waiting installs in %s', async (lng, fetched, one, two) => {
    const i18n = i18next.createInstance();
    await i18n.init({ lng, fallbackLng: 'en', resources: { [lng]: { translation: withEnglish(fetched) }, en: { translation: en } } });

    expect(i18n.t('INSTALL_QUEUE_WAITING_ONLY', { count: 1 })).toBe(one);
    expect(i18n.t('INSTALL_QUEUE_WAITING_ONLY', { count: 2 })).toBe(two);
  });
});

describe('QueuedInstallsIndicator', () => {
  it('renders waiting-only queue before the pipeline starts', () => {
    render(
      <QueuedInstallsIndicator
        queue={{
          active: null,
          queued: [
            { urn: 'plane:ci-marketplace', name: 'Plane' },
            { urn: 'cloudreve:ci-marketplace', name: 'Cloudreve' },
          ],
        }}
        isLoading={false}
      />,
    );

    expect(screen.getByTestId('queued-installs-indicator')).toBeInTheDocument();
    expect(screen.getByText('2 installs waiting in queue')).toBeInTheDocument();
    expect(screen.getByText('Waiting: Plane, Cloudreve')).toBeInTheDocument();
  });

  it('renders active install with queued followers', () => {
    render(
      <QueuedInstallsIndicator
        queue={{
          active: { urn: 'plane:ci-marketplace', name: 'Plane' },
          queued: [{ urn: 'cloudreve:ci-marketplace', name: 'Cloudreve' }],
        }}
        isLoading={false}
      />,
    );

    expect(screen.getByText('INSTALL_QUEUE_ACTIVE_AND_WAITING:Plane:1')).toBeInTheDocument();
  });

  it('renders active-only state for a single install', () => {
    render(
      <QueuedInstallsIndicator
        queue={{
          active: { urn: 'plane:ci-marketplace', name: 'Plane' },
          queued: [],
        }}
        isLoading={false}
      />,
    );

    expect(screen.getByText('Installing Plane')).toBeInTheDocument();
  });

  it('renders nothing when the queue is empty', () => {
    const { container } = render(<QueuedInstallsIndicator queue={{ active: null, queued: [] }} isLoading={false} />);

    expect(container).toBeEmptyDOMElement();
  });
});
