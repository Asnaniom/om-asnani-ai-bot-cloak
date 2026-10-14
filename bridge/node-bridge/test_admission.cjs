const {test} = require('node:test');
const assert = require('node:assert/strict');
const {classify} = require('./bot-browser.cjs');
test('Zoom rejection does not become joined', () => {
  assert.equal(classify({text: "Automated bots aren't allowed to join this meeting", meetingApp:false, leaveButton:false, toolbar:false}), 'blocked');
});
test('preview and waiting room do not become joined', () => {
  assert.equal(classify({text:'Start Video Join', meetingApp:false, leaveButton:false, toolbar:true}), 'joining');
  assert.equal(classify({text:'Please wait for the host to start', meetingApp:false, leaveButton:false, toolbar:false}), 'waiting');
});
test('all admission indicators required; chat mentioning bots does not reject an admitted session', () => {
  const active={meetingApp:true,leaveButton:true,toolbar:true,text:"Someone says automated bots aren't allowed"};
  assert.equal(classify(active),'joined');
  assert.notEqual(classify({...active,leaveButton:false}),'joined');
  assert.notEqual(classify({...active,toolbar:false}),'joined');
});
