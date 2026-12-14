import type { ReactNode } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { PremiumLockIcon } from './icons/PremiumLockIcon';
import { useLanguage } from '../i18n';
import { useWalletContext } from '../layouts/RootLayout';
import { useManagementAccess } from '../lib/billing/useManagementAccess';

/**
 * Wraps a Gestão page (Financeiro, Project Flow). A free account sees a short
 * notice with the button to subscribe instead of the page; paid plans see the
 * page. The data itself is protected by the database rules, not by this.
 */
export function ManagementGate({ children }: { children: ReactNode }) {
  const access = useManagementAccess();

  if (access === 'loading') {
    return (
      <div className="flex flex-1 items-center justify-center py-24 text-ink-muted">
        <Loader2 size={22} className="animate-spin" aria-hidden="true" />
      </div>
    );
  }
  if (access === 'blocked') return <ManagementPaywall />;
  return <>{children}</>;
}

function ManagementPaywall() {
  const { messages } = useLanguage();
  const { openUpgradeModal } = useWalletContext();
  const t = messages.managementPaywall;

  return (
    <div className="flex flex-1 items-center justify-center px-6 py-16">
      <div className="w-full max-w-lg rounded-2xl border border-border bg-surface p-8 text-center shadow-sm">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-sapphire-light px-3 py-1 text-xs font-semibold text-sapphire">
          <PremiumLockIcon size={13} />
          {t.badge}
        </span>
        <h1 className="mt-4 text-xl font-semibold text-ink">{t.title}</h1>
        <p className="mt-2 text-sm text-ink-secondary">{t.body}</p>

        <ul className="mx-auto mt-5 grid max-w-sm grid-cols-1 gap-2 text-left sm:grid-cols-2">
          {t.features.map((f) => (
            <li key={f} className="flex items-center gap-2 text-sm text-ink">
              <Check size={16} className="shrink-0 text-sapphire" aria-hidden="true" />
              {f}
            </li>
          ))}
        </ul>

        <button
          type="button"
          onClick={openUpgradeModal}
          className="mt-7 rounded-lg bg-sapphire px-6 py-2.5 text-sm font-semibold text-white shadow-glow transition hover:bg-sapphire-hover"
        >
          {t.cta}
        </button>
        <p className="mt-4 text-xs text-ink-muted">{t.note}</p>
      </div>
    </div>
  );
}
