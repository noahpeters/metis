export const cabinitronRepository = 'from-trees/cabinitron';
export const uiEvidenceRequired = 'review_ui_evidence_required';

export function requiresUiEvidence(source, changeSet) {
  return source.adapter === 'artifacts' && source.repository === cabinitronRepository &&
    (!changeSet || changeSet.changes.some(({path}) => /^(app|public|ui-assets)\/|\.(css|html|tsx|jsx)$/.test(path)));
}
