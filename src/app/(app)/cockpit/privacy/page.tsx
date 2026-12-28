import { getDb } from "@/infra/db";
import { endUserConsents, userConsentsLog } from "@/drizzle/schema";
import { and, eq, sql } from "drizzle-orm";
import { getServerSessionUser } from "@/infra/auth/session";
import { redirect } from "next/navigation";
import { PrivacyControlsClient } from "./_components/PrivacyControlsClient";

export const dynamic = 'force-dynamic';

export default async function PrivacyCockpitPage() {
    const session = await getServerSessionUser();
    if (!session || !session.tenantId || session.role !== 'admin') {
        redirect('/login');
    }
    const tenantId = session.tenantId;

    const db = await getDb();

    const [consentedResult] = await db
        .select({ count: sql<number>`count(*)` })
        .from(endUserConsents)
        .where(and(eq(endUserConsents.tenantId, tenantId), eq(endUserConsents.consentGiven, true)));

    const [revokedResult] = await db
        .select({ count: sql<number>`count(*)` })
        .from(endUserConsents)
        .where(and(eq(endUserConsents.tenantId, tenantId), eq(endUserConsents.consentGiven, false)));

    const [adminResult] = await db
        .select({ count: sql<number>`count(*)` })
        .from(userConsentsLog)
        .where(and(eq(userConsentsLog.tenantId, tenantId), eq(userConsentsLog.source, 'admin_api')));

    const [blockedResult] = await db
        .select({ totalBlocked: sql<number>`sum(${endUserConsents.blockedAttempts})` })
        .from(endUserConsents)
        .where(eq(endUserConsents.tenantId, tenantId));

    const totalBlocked = blockedResult?.totalBlocked || 0;

    return (
        <div className="p-8 max-w-5xl mx-auto font-sans">
            <h1 className="text-3xl font-bold mb-8 text-gray-900">Privacidade e consentimento</h1>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-6 mb-8">
                <div className="p-6 bg-green-50 rounded-xl border border-green-200 shadow-sm">
                    <h2 className="text-sm font-semibold text-green-700 uppercase tracking-widest mb-2">Registros positivos</h2>
                    <p className="text-4xl font-bold text-green-900">{consentedResult.count}</p>
                    <p className="text-xs text-green-600 mt-2">Por chave, sem consolidar versões</p>
                </div>

                <div className="p-6 bg-red-50 rounded-xl border border-red-200 shadow-sm">
                    <h2 className="text-sm font-semibold text-red-700 uppercase tracking-widest mb-2">Registros negativos</h2>
                    <p className="text-4xl font-bold text-red-900">{revokedResult.count}</p>
                    <p className="text-xs text-red-600 mt-2">Inclui tentativas sem aceite</p>
                </div>

                <div className="p-6 bg-gray-50 rounded-xl border border-gray-200 shadow-sm">
                    <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-widest mb-2">Decisões administrativas</h2>
                    <p className="text-4xl font-bold text-gray-900">{adminResult.count}</p>
                    <p className="text-xs text-gray-600 mt-2">Registros no histórico, incluindo repetições</p>
                </div>

                <div className="p-6 bg-orange-50 rounded-xl border border-orange-200 shadow-sm">
                    <h2 className="text-sm font-semibold text-orange-700 uppercase tracking-widest mb-2">Tentativas bloqueadas</h2>
                    <p className="text-4xl font-bold text-orange-900">{totalBlocked}</p>
                    <p className="text-xs text-orange-600 mt-2">Soma registrada por falta de consentimento</p>
                </div>
            </div>

            <PrivacyControlsClient tenantId={tenantId} />
        </div>
    );
}
