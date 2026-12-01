const defaultGroup = {id: 'default', name: 'Default', sessionIds: []};
export const defaultGroupId = defaultGroup.id;

export function createTerminalWorkspace() {
  const panes = new Map();
  let groups = [defaultGroup];
  let names = {};
  let groupLayouts = {};

  function groupFor(id) {
    return groups.find(group => group.sessionIds.includes(id));
  }

  function groupSessionIds(group) {
    const ids = group.sessionIds.filter(id => panes.has(id));
    if (group.id === defaultGroupId) ids.push(...[...panes.keys()].filter(id => !groupFor(id)));
    return ids;
  }

  return {
    panes,
    get groups() { return groups; },
    get groupLayouts() { return groupLayouts; },
    groupFor,
    groupSessionIds,
    sessionIds(groupId) {
      const group = groups.find(group => group.id === groupId);
      return group ? groupSessionIds(group) : [...panes.keys()];
    },
    sessionName(id) { return names[id]; },
    titleFor(id, index) {
      return Object.prototype.hasOwnProperty.call(names, id) && names[id] || panes.get(id)?.title || 'Terminal ' + (index + 1);
    },
    syncGroups(message) {
      names = message.sessionNames && typeof message.sessionNames === 'object' ? message.sessionNames : {};
      groupLayouts = message.groupLayouts && typeof message.groupLayouts === 'object' ? message.groupLayouts : {};
      const received = Array.isArray(message.groups) ? message.groups : [];
      groups = received.filter(group => typeof group?.id === 'string' && typeof group.name === 'string' && Array.isArray(group.sessionIds));
      if (!groups.length) groups = [defaultGroup];
    },
    resetGroups() {
      groups = [defaultGroup];
      names = {};
      groupLayouts = {};
    },
  };
}
