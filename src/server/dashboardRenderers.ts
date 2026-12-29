export const renderers = `
    function esc(s) {
      return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }
    async function loadData(){ return refresh(); }
    function provClass(outcome) {
      var o = String(outcome || 'unknown').toLowerCase();
      if (o === 'observed' || o === 'pass') return 'prov-observed';
      if (o === 'reported' || o === 'deferred') return 'prov-reported';
      if (o === 'fail' || o === 'blocked') return 'prov-fail';
      return 'prov-unknown';
    }
    function fmtMetricOrNa(v, suffix) {
      return (v === null || v === undefined) ? 'n/a' : esc(v) + (suffix || '');
    }
    function renderTraceTimeline(traceData, selectedShortId) {
      var heading = '<h3>Relay Trace Timeline</h3>';
      if (!traceData || !Array.isArray(traceData.traces)) {
        return heading + '<small>Trace history unavailable.</small>';
      }
      var statusNote = traceData.historyStatus === 'unavailable'
        ? '<span class="gap-badge">trace_history_unavailable</span>' + (traceData.historyReason ? '<small>' + esc(traceData.historyReason) + '</small>' : '')
        : '';
      if (traceData.traces.length === 0) {
        return heading + statusNote + '<small>No task traces recorded yet.</small>';
      }
      var chosen = selectedShortId
        ? traceData.traces.filter(function (t) { return t.shortId === selectedShortId; })
        : traceData.traces;
      if (selectedShortId && chosen.length === 0) {
        return heading + statusNote + '<small>No trace recorded for this task.</small>';
      }
      return heading + statusNote + chosen.map(function (t) {
        var meta = '<div class="trace-meta">' +
          '<code>' + esc(t.shortId) + '</code>' +
          '<span>' + esc(t.state) + '</span>' +
          '<span>r' + esc(t.revision) + '</span>' +
          '<span>owner: ' + esc(t.owner || 'unclaimed') + '</span>' +
          '</div>';
        var gaps = (t.gaps && t.gaps.length)
          ? '<div>' + t.gaps.map(function (g) { return '<span class="gap-badge">' + esc(g) + '</span>'; }).join('') + '</div>'
          : '';
        var attempts = (t.attempts && t.attempts.length)
          ? '<ol class="trace-list">' + t.attempts.map(function (ev) {
              var lineage = ev.parent ? esc(ev.parent) + ' → ' + esc(ev.actor) : esc(ev.actor);
              var ts = ev.at ? esc(new Date(ev.at).toLocaleTimeString()) : 'unknown time';
              return '<li class="trace-item">' +
                '<span class="prov-pill ' + provClass(ev.outcome) + '">' + esc(ev.outcome || 'unknown') + '</span> ' +
                '<strong>' + lineage + '</strong> · ' + esc(ev.action) +
                ' <small>r' + esc(ev.revision) + ' · ' + ts + '</small>' +
                '</li>';
            }).join('') + '</ol>'
          : '<p><small>No lifecycle or handoff attempts recorded for this task.</small></p>';
        var receipts = (t.proofReceipts && t.proofReceipts.length)
          ? t.proofReceipts.map(function (r) {
              var digests = r.sourceDigests && typeof r.sourceDigests === 'object' ? Object.keys(r.sourceDigests) : [];
              var est = r.estimated || {};
              var meas = r.measured || {};
              return '<div class="trace-receipt">' +
                '<span class="prov-pill ' + provClass(r.provenance) + '">' + esc(r.provenance || 'unknown') + '</span> ' +
                '<code>' + esc(r.host || 'unknown') + '/' + esc(r.surface || 'unknown') + '</code> · ' +
                'status: ' + esc(r.terminalStatus || 'unknown') + ' · coverage: ' + esc(r.coverage || 'unknown') +
                '<br><small>est. capsule: ' + fmtMetricOrNa(est.capsuleTokens, ' tok') +
                ' · est. avoided: ' + fmtMetricOrNa(est.coldReadTokensAvoided, ' tok') +
                ' · measured wall: ' + fmtMetricOrNa(meas.wallMs, ' ms') +
                ' · pins: ' + esc(digests.length) +
                (digests.length ? ' (' + esc(digests.slice(0, 4).join(', ')) + ')' : '') +
                '</small></div>';
            }).join('')
          : '';
        return '<div class="trace-task">' + meta + gaps + attempts + receipts + '</div>';
      }).join('');
    }
    var latestTraces = null;
    async function loadTraces(){
      const response=await fetch('/api/tasks/traces');
      if(!response.ok)throw Error();
      latestTraces=await response.json();
      return latestTraces;
    }
    function renderRecoveryCard(r, selectedTaskId) {
      if (!r || !r.observed) return '<p class="empty">Recovery status unavailable.</p>';
      var obs = r.observed;
      var freshActiveClaim = isFreshCleanActiveClaim(r);
      var leaseExpired = obs.leaseStatus === 'expired';
      var badgeClass = r.snapshotStatus === 'corrupt'
        ? 'prov-fail'
        : (freshActiveClaim ? 'prov-unknown' : ((r.uncleanTerminationDetected || leaseExpired) ? 'prov-fail' : (r.recoveryStatus === 'complete' ? 'prov-pass' : 'prov-unknown')));
      var statusBadge = '<span class="prov-pill ' + badgeClass + '">' +
        esc(r.recoveryStatus) +
        (freshActiveClaim ? ' · active lease' : (r.uncleanTerminationDetected ? ' · unclean exit' : '')) +
        (leaseExpired ? ' · lease expired' : '') +
        (r.snapshotStatus === 'corrupt' ? ' · corrupt snapshot' : '') + '</span>';
      var rawWarnings = Array.isArray(r.warnings) ? r.warnings : [];
      var visibleWarnings = freshActiveClaim
        ? rawWarnings.filter(function (w) { return !/clean exit/i.test(String(w)); })
        : rawWarnings;
      var infoNote = freshActiveClaim
        ? 'Lease is actively held by ' + (obs.owner || 'current agent') + ' (acquired via recover --claim; run \`hypersabmemory task release\` when finished).'
        : ((r.uncleanTerminationDetected && obs.leaseStatus === 'active')
          ? 'Note: lease is still active (not yet released). Run \`hypersabmemory task release\` for a clean handoff, or review changed files if the prior agent crashed.'
          : '');
      var warnHtml = (visibleWarnings.length
        ? '<p class="rec-warn">' + visibleWarnings.map(function (w) { return '! ' + esc(w); }).join('<br>') + '</p>'
        : '') + (infoNote ? '<p class="rec-meta">' + esc(infoNote) + '</p>' : '');
      var objText = obs.objective ? esc(obs.objective) : '<span class="empty">unknown (not recorded)</span>';
      var nextHtml = (obs.nextActions && obs.nextActions.length)
        ? '<ul>' + obs.nextActions.map(function (n) { return '<li>→ ' + esc(n) + '</li>'; }).join('') + '</ul>'
        : '<p class="empty">unknown (not recorded)</p>';
      var blockerItems = (obs.blockers || []).concat(obs.openIssues || []);
      var blockerHtml = blockerItems.length
        ? '<ul>' + blockerItems.map(function (b) { return '<li class="rec-warn">' + esc(b) + '</li>'; }).join('') + '</ul>'
        : '<p class="empty">none recorded</p>';
      var fileHtml = (obs.relevantFiles && obs.relevantFiles.length)
        ? '<ul>' + obs.relevantFiles.slice(0, 6).map(function (f) {
            var stale = r.staleSources && r.staleSources.indexOf(f) >= 0;
            return '<li>' + esc(f) + (stale ? ' <span class="rec-warn">[stale]</span>' : '') + '</li>';
          }).join('') + '</ul>'
        : '<p class="empty">none observed</p>';
      var unknownNote = (r.unknown && r.unknown.length) ? 'unknown: ' + esc(r.unknown.join(', ')) : 'no missing fields';
      var policyNote = r.retainedPolicy && r.retainedPolicy.excluded
        ? 'Never stored: ' + esc(r.retainedPolicy.excluded.join(' · '))
        : '';
      var explicitTask = safeTaskId(selectedTaskId);
      var handoffCmd = 'hypersabmemory recover --format handoff --write HANDOFF.md' + (explicitTask ? ' --task ' + explicitTask : '');
      return '<div class="trace-meta">' + statusBadge +
        (r.activeTaskShortId ? ' <code>' + esc(r.activeTaskShortId) + '</code>' : '') +
        (obs.owner ? ' <span>owner: ' + esc(obs.owner) + '</span>' : '') +
        (obs.leaseStatus ? ' <span>lease: ' + esc(obs.leaseStatus) + '</span>' : '') +
        '</div>' + warnHtml +
        '<div class="rec-grid">' +
        '<div class="rec-box"><h4>Active objective</h4><p>' + objText + '</p></div>' +
        '<div class="rec-box"><h4>Next action</h4>' + nextHtml + '</div>' +
        '<div class="rec-box"><h4>Blockers &amp; issues</h4>' + blockerHtml + '</div>' +
        '<div class="rec-box"><h4>Relevant files</h4>' + fileHtml + '</div>' +
        '</div>' +
        '<div class="command"><code>' + esc(handoffCmd) + '</code><button data-copy="' + esc(handoffCmd) + '">Copy</button></div>' +
        '<p class="rec-meta">' + unknownNote + (policyNote ? '<br>' + policyNote : '') + '</p>';
    }
    function safeTaskId(id) {
      return (typeof id === 'string' && /^task_[a-f0-9-]+$/i.test(id)) ? id : '';
    }
    function isFreshCleanActiveClaim(r) {
      var ev = r && r.observed && r.observed.lastSessionActivity && r.observed.lastSessionActivity.lastEvent;
      return Boolean(
        r &&
        r.uncleanTerminationDetected &&
        r.observed.leaseStatus === 'active' &&
        ev &&
        ev.kind === 'recover_claim' &&
        String(ev.outcome || '').indexOf('after_unclean') === -1
      );
    }
    async function loadRecovery(){
      const res=selected?await fetch('/api/recovery?taskId='+encodeURIComponent(selected)):await fetch('/api/recovery');
      if(!res.ok)throw Error();
      return res.json();
    }
`;
