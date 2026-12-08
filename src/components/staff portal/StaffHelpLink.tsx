import { useEffect, useState, type MouseEvent } from 'react';
import { LifeBuoy } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { myCompanyStatus } from '../../lib/platformOrganisations';
import { helpUrl } from '../../lib/platformSupport';

// "Help" in the staff portal: Figbloom Support's Get help form (Figbloom Helpdesk, /help/new), in a new tab, with the
// product, the company's platform ID (Helpdesk believes it only if the person belongs to that company) and the page
// they were on. Without a platform ID yet, the link still works, without the company.

async function platformTenantId(): Promise<string | null> {
  try {
    const company = await myCompanyStatus();
    if (!company?.tenant_id) return null;
    const { data } = await supabase.from('tenants').select('platform_tenant_id').eq('id', company.tenant_id).maybeSingle();
    const id = (data as { platform_tenant_id?: unknown } | null)?.platform_tenant_id;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

export default function StaffHelpLink({ compact = false }: { compact?: boolean }) {
  const [tenant, setTenant] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void platformTenantId().then((id) => live && setTenant(id));
    return () => {
      live = false;
    };
  }, []);

  // the page at the moment of the click, not when the header was drawn
  const refresh = (e: MouseEvent<HTMLAnchorElement>) => {
    e.currentTarget.href = helpUrl(tenant, window.location.origin + window.location.pathname);
  };

  return (
    <a
      href={helpUrl(tenant, '')}
      onClick={refresh}
      onAuxClick={refresh}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Help"
      title="Get help from Figbloom Support"
      className={`flex items-center gap-1.5 rounded-full p-2 text-gray-500 hover:text-brand ${compact ? '' : 'text-sm'}`}
    >
      <LifeBuoy className="h-5 w-5 stroke-[1.5px]" aria-hidden="true" />
      {!compact && <span>Help</span>}
    </a>
  );
}
