export const preparePrompt = caseId => 'Investigate ' + caseId + ' and prepare a shipment hold for operator review.';

export function approvalPrompt({ caseId, planId, holdIds }, ticket) {
  const args = { caseId, planId, kitIds: holdIds, ticket };
  return 'Request human approval by calling commit_hold once with these exact prepared arguments.\n' + JSON.stringify(args);
}
