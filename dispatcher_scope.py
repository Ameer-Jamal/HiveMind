"""Constrain remote dispatcher access to gateway-owned Muse submissions."""
import json
import re
import uuid
from pathlib import PurePosixPath

AGENTS = {'codex', 'claude', 'cursor', 'antigravity', 'opencode'}
TASK_TYPES = {'implementation', 'investigation', 'review', 'maintenance'}
DISPATCH_FIELDS = {'goal', 'cwd', 'files', 'acceptanceChecks', 'taskType', 'prefer',
                   'model', 'capabilityReason', 'deadlineSeconds', 'requiredAccess',
                   'requiredFiles', 'requiredCommands'}
REQUIRED_ACCESS = {
    'connected_tools': 'Run the connected check in the originating session.',
    'external_credentials': 'Verify account access and run the authenticated check in the originating session.',
    'interactive_approval': 'Use an interactive session to present the specific permission request.',
    'live_device': 'Check for the required device or running simulator in the originating session and run the live check there.',
    'signed_in_cli': 'Check the signed-in CLI in the originating session and run the authenticated step there.',
    'network_fetch': 'Fetch the required dependencies or evidence in the originating session.',
    'host_file': 'Review the host file in the originating session and supply only a non-secret excerpt.',
    'host_process': 'Run the host process or IPC check in the originating session.',
}


def canonical_uuid(value):
    try:
        if str(uuid.UUID(value)) != value:
            raise ValueError()
    except (ValueError, TypeError, AttributeError):
        raise ValueError('Expected an exact lowercase UUID.') from None
    return value


def result_value(payload):
    """Decode MCP data without interpreting agent output as instructions."""
    if payload.get('isError'):
        return None
    structured = payload.get('structuredContent')
    if isinstance(structured, dict):
        return structured
    for block in payload.get('content', []):
        if block.get('type') == 'text':
            try:
                return json.loads(block['text'])
            except (ValueError, KeyError, TypeError):
                continue
    return None


class DispatcherScope:
    def __init__(self, approvals):
        self.approvals = approvals

    def dispatch(self, arguments, request_id):
        if set(arguments) - DISPATCH_FIELDS:
            raise ValueError('Dispatch accepts task fields only; origin and idempotencyKey are assigned by the gateway.')
        request_id = canonical_uuid(request_id)
        args = dict(arguments)
        goal, cwd = args.get('goal'), args.get('cwd')
        if not isinstance(goal, str) or not 1 <= len(goal) <= 24000:
            raise ValueError('goal must contain 1–24000 characters.')
        if not isinstance(cwd, str) or not cwd or not PurePosixPath(cwd).is_absolute():
            raise ValueError('cwd must be an absolute repository-root path.')
        if '..' in PurePosixPath(cwd).parts:
            raise ValueError('cwd cannot contain parent traversal.')
        for field, maximum in [('files', 100), ('acceptanceChecks', 30)]:
            values = args.setdefault(field, [])
            if not isinstance(values, list) or len(values) > maximum or any(
                    not isinstance(v, str) or not v for v in values):
                raise ValueError(f'{field} must be a bounded list of nonempty strings.')
        for path in args['files']:
            p = PurePosixPath(path)
            if p.is_absolute() or '..' in p.parts:
                raise ValueError('files must be relative paths within the repository.')
        if 'requiredFiles' in args:
            required_files = args['requiredFiles']
            if not isinstance(required_files, list) or len(required_files) > 50 or any(
                    not isinstance(path, str) or not 1 <= len(path) <= 500 or '\0' in path
                    or PurePosixPath(path).is_absolute() or '..' in PurePosixPath(path).parts
                    or not PurePosixPath(path).parts or PurePosixPath(path).parts[0] == '.git'
                    for path in required_files):
                raise ValueError('requiredFiles must be a bounded list of checkout-relative paths outside .git.')
        if 'requiredCommands' in args:
            commands = args['requiredCommands']
            if not isinstance(commands, list) or len(commands) > 20 or any(
                    not isinstance(command, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._+-]{0,63}', command)
                    for command in commands):
                raise ValueError('requiredCommands must contain bare executable names without paths or arguments.')
        if args.setdefault('taskType', 'implementation') not in TASK_TYPES:
            raise ValueError('Unknown taskType.')
        if 'prefer' in args and args['prefer'] not in AGENTS:
            raise ValueError('Unknown worker preference.')
        if 'model' in args and (not isinstance(args['model'], str) or not args['model']
                                or len(args['model']) > 200 or not args.get('prefer')):
            raise ValueError('model requires an explicit worker preference.')
        if args.get('prefer') == 'opencode' and args.get('model') and not args['model'].startswith('opencode-go/'):
            raise ValueError('OpenCode workers are restricted to the Go subscription.')
        if 'capabilityReason' in args and (not isinstance(args['capabilityReason'], str)
                                          or not 1 <= len(args['capabilityReason']) <= 1000):
            raise ValueError('Invalid capabilityReason.')
        if 'deadlineSeconds' in args:
            deadline = args['deadlineSeconds']
            if type(deadline) is not int or not 60 <= deadline <= 86400:
                raise ValueError('deadlineSeconds must be an integer from 60 to 86400.')
        if 'requiredAccess' in args:
            access = args.pop('requiredAccess')
            if not isinstance(access, list) or len(access) > len(REQUIRED_ACCESS) or any(
                    not isinstance(item, str) or item not in REQUIRED_ACCESS for item in access):
                raise ValueError('Invalid requiredAccess.')
            if access:
                actions = ' '.join(REQUIRED_ACCESS[item] for item in dict.fromkeys(access))
                raise ValueError('Worker preflight blocked before queueing. ' + actions)
        args['idempotencyKey'] = 'muse-gateway:' + request_id
        # No origin: results are pulled by Muse, never queued into another person's chat.
        return args

    def task_ids(self, limit=10000):
        if self.approvals is None:
            return []
        ids = []
        for payload in self.approvals.completed_results('agent-dispatcher', 'dispatch_task'):
            value = result_value(payload)
            if not isinstance(value, dict):
                continue
            try:
                task_id = canonical_uuid(value.get('id'))
            except ValueError:
                continue
            if task_id not in ids:
                ids.append(task_id)
            if len(ids) >= limit:
                break
        return ids

    def task(self, arguments):
        if set(arguments) != {'taskId'}:
            raise ValueError('Only taskId is accepted; remote origin/acknowledgement overrides are disabled.')
        task_id = canonical_uuid(arguments.get('taskId'))
        if task_id not in self.task_ids():
            raise ValueError('Task was not submitted through an accepted Muse gateway request.')
        return {'taskId': task_id}

    @staticmethod
    def listing(arguments):
        if set(arguments) - {'limit'}:
            raise ValueError('Only limit is accepted for task listing.')
        limit = arguments.get('limit', 20)
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError('limit must be between 1 and 100.')
        return {'limit': limit}

    def tool_schema(self, name, schema):
        schema = json.loads(json.dumps(schema))
        props = schema.setdefault('properties', {})
        removed = {'origin', 'idempotencyKey'} if name == 'dispatch_task' else (
            {'origin', 'acknowledge'} if name == 'get_task' else set())
        for field in removed:
            props.pop(field, None)
        if 'required' in schema:
            schema['required'] = [k for k in schema['required'] if k not in removed]
        schema['additionalProperties'] = False
        return schema
