import { chatSlot } from './chat.js';
import { shareVideoSlot } from './share-video.js';
import { listDmsSlot } from './list-dms.js';
import { conversationMessagesSlot } from './conversation-messages.js';
import { favoritesSlot } from './favorites.js';
import { helpSlot } from './help.js';

/** 内置业务槽位（可插拔插件清单）；新增业务只需实现槽位契约并在 extraSlots 注入或加到这里。 */
export const builtInSlots = [
	chatSlot,
	shareVideoSlot,
	listDmsSlot,
	conversationMessagesSlot,
	favoritesSlot,
	helpSlot
];
