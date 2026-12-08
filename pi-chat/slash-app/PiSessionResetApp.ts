import {
    IConfigurationExtend, IHttp, IModify, IPersistence, IRead,
} from '@rocket.chat/apps-engine/definition/accessors';
import {
    ApiEndpoint, ApiSecurity, ApiVisibility, IApiEndpointInfo, IApiRequest, IApiResponse,
} from '@rocket.chat/apps-engine/definition/api';
import { App } from '@rocket.chat/apps-engine/definition/App';
import { RocketChatAssociationModel, RocketChatAssociationRecord } from '@rocket.chat/apps-engine/definition/metadata';
import { ISlashCommand, SlashCommandContext } from '@rocket.chat/apps-engine/definition/slashcommands';

const workerName = 'rocket-admin-bot';
const pending = new RocketChatAssociationRecord(RocketChatAssociationModel.MISC, 'pi-reset-pending');
const association = (id: string) => new RocketChatAssociationRecord(RocketChatAssociationModel.MISC, `pi-reset-${id}`);
type Reset = { room: string; sender: string; id: string; ts: string };

class NewSession implements ISlashCommand {
    public command = 'new-bot-session';
    public i18nParamsExample = '';
    public i18nDescription = 'New_Bot_Session';
    public providesPreview = false;

    public async executor(context: SlashCommandContext, read: IRead, _modify: IModify, _http: IHttp, persistence: IPersistence): Promise<void> {
        const sender = context.getSender();
        const room = context.getRoom();
        const worker = await read.getUserReader().getByUsername(workerName);
        const appUser = await read.getUserReader().getAppUser();
        const notifier = read.getNotifier();
        const notify = async (text: string) => {
            if (appUser) {
                await notifier.notifyUser(sender,
                    notifier.getMessageBuilder().setRoom(room).setSender(appUser).setText(text).getMessage());
            }
        };
        if (context.getArguments().length) {
            await notify('Usage: /new-bot-session');
            return;
        }
        if (!worker || sender.id === worker.id || !['c', 'p', 'd'].includes(room.type)) {
            await notify('The Pi bot cannot start a session in this room.');
            return;
        }
        const members = await read.getRoomReader().getMembers(room.id);
        if (!members.some((member) => member.id === worker.id) || !members.some((member) => member.id === sender.id)
                || (room.type === 'd' && members.length !== 2)) {
            await notify('The Pi bot must be a member of this room.');
            return;
        }
        const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const job: Reset = { room: room.id, sender: sender.id, id, ts: new Date().toISOString() };
        await persistence.createWithAssociations(job, [pending, association(id)]);
        await notify('Pi session reset queued for this room.');
    }
}

class ResetQueue extends ApiEndpoint {
    public path = 'resets';
    public authRequired = true;

    public async get(request: IApiRequest, _endpoint: IApiEndpointInfo, read: IRead): Promise<IApiResponse> {
        if (request.user?.username !== workerName) {
            return { status: 403, content: { success: false } };
        }
        const jobs = await read.getPersistenceReader().readByAssociation(pending) as Array<Reset>;
        jobs.sort((a, b) => a.ts.localeCompare(b.ts));
        return this.success({ requests: jobs.slice(0, 100) });
    }

    public async post(request: IApiRequest, _endpoint: IApiEndpointInfo, read: IRead, _modify: IModify, _http: IHttp, persistence: IPersistence): Promise<IApiResponse> {
        if (request.user?.username !== workerName) {
            return { status: 403, content: { success: false } };
        }
        const { room, id } = request.content ?? {};
        if (typeof room !== 'string' || typeof id !== 'string' || !/^\d{13}-[a-z0-9]{1,20}$/.test(id)) {
            return { status: 400, content: { success: false } };
        }
        const key = association(id);
        const jobs = await read.getPersistenceReader().readByAssociation(key) as Array<Reset>;
        if (jobs.some((job) => job.room !== room)) {
            return { status: 400, content: { success: false } };
        }
        await persistence.removeByAssociation(key);
        return this.success({ success: true });
    }
}

export class PiSessionResetApp extends App {
    protected async extendConfiguration(configuration: IConfigurationExtend): Promise<void> {
        await configuration.slashCommands.provideSlashCommand(new NewSession());
        await configuration.api.provideApi({ visibility: ApiVisibility.PUBLIC, security: ApiSecurity.UNSECURE, endpoints: [new ResetQueue(this)] });
    }
}
