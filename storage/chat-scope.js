/**
 * Lightweight chat scope capture and comparison, independent of Amily2 internals.
 */

export function normalizeChatId(value) {
    if (value === undefined || value === null) return '';
    const text = String(value).trim();
    return text.length > 0 ? text : '';
}

export function captureChatScope(context) {
    const rawChatId = context?.chatId
        ?? context?.chat_metadata?.chat_id
        ?? context?.chatMetadata?.chat_id
        ?? '';
    const chatId = normalizeChatId(rawChatId);
    const characterId = context?.characterId !== undefined && context?.characterId !== null
        ? String(context.characterId)
        : '';
    const groupId = context?.groupId !== undefined && context?.groupId !== null
        ? String(context.groupId)
        : '';
    return Object.freeze({
        chatId,
        characterId,
        groupId,
    });
}

export function chatScopesMatch(left, right) {
    if (!left || !right) return false;
    return left.chatId === right.chatId
        && left.characterId === right.characterId
        && left.groupId === right.groupId;
}
