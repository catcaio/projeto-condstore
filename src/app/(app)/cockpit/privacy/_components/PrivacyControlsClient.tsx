'use client';

import { useState } from 'react';

export function PrivacyControlsClient({ tenantId }: { tenantId: string }) {
    const [loading, setLoading] = useState(false);
    const [phoneHash, setPhoneHash] = useState('');
    const [feedback, setFeedback] = useState<{ type: 'success' | 'error', msg: string } | null>(null);

    const [contactId, setContactId] = useState('');
    const [operation, setOperation] = useState('');
    const [pending, setPending] = useState(false);

    async function minimize() {
        if (!pending && !confirm('Confirma que verificou o titular, o vínculo exclusivo do contato e o pedido de exclusão? A remoção do conteúdo pessoal vinculado é irreversível. Registros comerciais, evidência mínima e cópias externas exigem tratamento separado.')) return;
        const key = operation || crypto.randomUUID();
        setOperation(key);
        setLoading(true);
        setFeedback(null);
        try {
            const response = await fetch(`/api/tenants/${tenantId}/privacy/purge-user`, {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
                body: JSON.stringify({ phoneHash: phoneHash.trim(), scope: 'minimize', contactId: contactId.trim(),
                    subjectVerified: true, retryVectors: pending }),
            });
            const result = await response.json();
            if (response.status === 503 && result.sqlCommitted && result.retryVectors) {
                setPending(true);
                throw Error('SQL concluído. Limpeza vetorial pendente. Guarde o identificador da operação e retome apenas os vetores.');
            }
            if (response.status === 409) throw Error('Identidade ou operação exige revisão humana. Não gere outra chave para contornar o bloqueio.');
            if (!response.ok || result.scope !== 'minimize' || result.completeErasure !== false || result.status !== 'ok') {
                throw Error('Resultado não confirmado. Confira a operação antes de repetir.');
            }
            setFeedback({ type: 'success', msg: 'Minimização dos registros vinculados concluída. Confira os itens de revisão manual, terceiros e backups.' });
            setPending(false);
            setContactId('');
            setPhoneHash('');
            setOperation('');
        } catch (error) {
            setFeedback({ type: 'error', msg: error instanceof Error ? error.message : 'Confira a operação antes de repetir.' });
        } finally {
            setLoading(false);
        }
    }

    async function handleAction(action: 'revoke' | 'purge' | 'export') {
        if (!phoneHash.trim()) {
            setFeedback({ type: 'error', msg: 'Informe o hash do telefone para esta ação.' });
            return;
        }

        if (action === 'purge' && !confirm('Revogar o consentimento e excluir as mensagens de transporte? A transcrição do atendimento, os contatos, o funil, os vetores e o histórico de consentimento permanecem. A remoção das mensagens é irreversível.')) {
            return;
        }

        setLoading(true);
        setFeedback(null);

        try {
            const endpoint = `/api/tenants/${tenantId}/privacy/${action}`;

            const res = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phoneHash: phoneHash.trim() }),
            });
            if (!res.ok) {
                throw new Error(res.status === 409 ? 'Identidade exige revisão.' :
                    'Não foi possível confirmar a ação. Confira o histórico antes de tentar novamente.');
            }

            if (action === 'export') {
                const blob = await res.blob();
                const url = window.URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `privacy_export_${phoneHash.substring(0, 8)}.json`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setFeedback({ type: 'success', msg: 'Resumo de consentimento baixado.' });
            } else {
                const result = await res.json();
                if (!result.success || (action === 'purge' && result.completeErasure !== false)) {
                    throw new Error('Resultado não confirmado. Confira o histórico.');
                }
                setFeedback({ type: 'success', msg: action === 'purge'
                    ? 'Consentimento revogado. Mensagens de transporte removidas. A transcrição e os demais registros permanecem.'
                    : 'Consentimento revogado. Nenhum conteúdo foi excluído.' });
            }

        } catch (e: any) {
            setFeedback({ type: 'error', msg: e.message });
        } finally {
            setLoading(false);
        }
    }

    return (
        <div className="p-6 bg-white rounded-xl shadow border border-gray-100 mt-8">
            <h3 className="text-lg font-semibold border-b pb-4 mb-4">Controles Manuais de Operação</h3>
            <p className="text-sm text-gray-500 mb-6">
                A opção de excluir mensagens de transporte revoga o consentimento e remove apenas mensagens de transporte. A transcrição do atendimento, os contatos, o funil, os vetores e o histórico de consentimento permanecem. Encaminhe pedidos de exclusão integral para análise.
            </p>

            <div className="flex flex-col gap-4 max-w-md">
                <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">Hash do telefone</label>
                    <input
                        type="text"
                        className="w-full text-sm font-mono p-2 border border-gray-300 rounded focus:ring-2 focus:ring-blue-500 outline-none"
                        placeholder="Ex: a4f8b9ec..."
                        disabled={loading || !!operation}
                        value={phoneHash}
                        onChange={e => setPhoneHash(e.target.value)}
                    />
                </div>

                <div className="flex flex-wrap gap-2">
                    <button
                        onClick={() => handleAction('export')}
                        disabled={loading || !!operation}
                        className="px-3 py-2 bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-semibold rounded disabled:opacity-50"
                    >
                        Baixar resumo de consentimento
                    </button>
                    <button
                        onClick={() => handleAction('revoke')}
                        disabled={loading || !!operation}
                        className="px-3 py-2 bg-amber-100 hover:bg-amber-200 text-amber-800 text-xs font-semibold rounded disabled:opacity-50"
                    >
                        Revogar consentimento
                    </button>
                    <button
                        onClick={() => handleAction('purge')}
                        disabled={loading || !!operation}
                        className="px-3 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-semibold rounded disabled:opacity-50"
                    >
                        Excluir mensagens de transporte
                    </button>
                </div>

                <fieldset className="border-t pt-4 flex flex-col gap-2 text-sm">
                    <legend>Minimização por solicitação verificada</legend>
                    <p>Use o hash v1 acima e o contato verificado. A ação inclui transcrição, contato, funil e derivados vinculados. Não certifica exclusão integral.</p>
                    <label>ID do contato
                        <input className="w-full border p-2 font-mono" value={contactId}
                            disabled={loading || !!operation} onChange={e => setContactId(e.target.value)} />
                    </label>
                    {operation && <p className="break-all">Operação {operation}</p>}
                    <button className="bg-red-700 text-white rounded px-3 py-2"
                        disabled={loading || !contactId.trim() || !/^v1:[a-f0-9]{60}$/.test(phoneHash.trim())}
                        onClick={minimize}>
                        {pending ? 'Retomar limpeza vetorial' : 'Minimizar dados vinculados'}
                    </button>
                </fieldset>
                {feedback && (
                    <div className={`mt-2 p-3 rounded text-sm ${feedback.type === 'error' ? 'bg-red-50 text-red-700 border border-red-200' : 'bg-green-50 text-green-700 border border-green-200'}`}>
                        {feedback.msg}
                    </div>
                )}
            </div>
        </div>
    );
}
