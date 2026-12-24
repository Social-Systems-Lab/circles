// Run from circles after building the unconfigured production app as kamooni-meetings-app:local-candidate.
// No published ports, external network, existing volumes, real cookies or delivery providers.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";

const network = "meeting-app-" + randomUUID();
const containers = [];
const env = {
    ...process.env,
    CIRCLES_JWT_SECRET: randomBytes(32).toString("hex"),
    KAMOONI_MEETING_BRIDGE: randomBytes(32).toString("hex"),
};
const docker = (...args) => execFileSync("docker", args, {
    env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 90000,
}).trim();
function start(alias, ...args) {
    const id = docker("run", "--pull=never", "--rm", "-d", "--network", network, "--network-alias", alias, ...args);
    assert.match(id, /^[a-f0-9]{64}$/);
    containers.push(id);
    return id;
}
async function ready(command) {
    for (let attempt = 0; attempt < 30; attempt++) {
        try {
            command();
            return;
        } catch (error) {
            if (attempt === 29) throw error;
            await wait(1000);
        }
    }
}

docker("network", "create", "--internal", network);
try {
    const db = start("db", "--tmpfs", "/data/db", "--tmpfs", "/data/configdb", "mongo:7.0");
    const mongo = (code) => docker("exec", db, "mongosh", "--quiet", "circles_stage1a_test_prodmeet", "--eval", code);
    await ready(() => mongo("db.runCommand({ping:1})"));
    mongo(`
        const id = '1'.repeat(24), did = 'did:example:meeting-test';
        db.serverSettings.insertOne({name:'Test', url:'https://kamooni.org', defaultCircleId:id, did:'did:example:test'});
        db.circles.insertOne({_id:ObjectId(id), name:'Synthetic Person', handle:'synthetic-person', did, createdBy:did,
            circleType:'user', enabledModules:['home','events'], isEmailVerified:true, accountStatus:'active',
            isPublic:true, visibility:'public', publishStatus:'published', accessRules:{events:{view:['everyone']}}});
        for (const [letter, props] of Object.entries({
            a:{}, b:{visibility:'private'}, c:{stage:'cancelled'}, d:{allowMeetingGuests:false},
            e:{endAt:new Date(Date.now()-60000)}, f:{kamooniMeeting:false},
        })) db.events.insertOne({_id:ObjectId(letter.repeat(24)),circleId:id,createdBy:did,stage:'open',
            visibility:'public',title:'Synthetic event',description:'Probe',kamooniMeeting:true,allowMeetingGuests:true,
            isVirtual:true,startAt:new Date(Date.now()-120000),endAt:new Date(Date.now()+3600000),...props});
    `);
    const app = start("circles", "-e", "CIRCLES_JWT_SECRET", "-e", "KAMOONI_MEETING_BRIDGE",
        "-e", "CIRCLES_MONGODB_DATABASE=circles_stage1a_test_prodmeet", "-e", "MONGODB_URI=mongodb://db:27017",
        "-e", "PORT=3000", "-e", "HOSTNAME=0.0.0.0", "-e", "CIRCLES_HOST=circles", "-e", "CIRCLES_PORT=3000",
        "-e", "CIRCLES_URL=https://kamooni.org", "-e", "EMAIL_TRANSPORT=postmark",
        "-e", "KAMOONI_MEETING_TARGET=production", "-e", "KAMOONI_MEETINGS_ENABLED=true",
        "kamooni-meetings-app:local-candidate");
    await ready(() => docker("exec", app, "node", "-e",
        "fetch('http://127.0.0.1:3000/api/version').then(r=>process.exit(r.ok?0:1))"));
    console.log(docker("exec", app, "node", "--input-type=module", "-e", `
        import assert from 'node:assert/strict';
        import { request } from 'node:http';
        function call(path, host='circles:3000', event, key=process.env.KAMOONI_MEETING_BRIDGE) {
            return new Promise((resolve,reject)=>{
                const headers={host};
                if(event) Object.assign(headers,{'x-meeting-event':event.repeat(24),'x-meeting-bridge':key});
                const req=request({hostname:'127.0.0.1',port:3000,path,headers,method:event?'POST':'GET'},res=>{
                    let body='';
                    res.on('data',d=>body+=d);
                    res.on('end',()=>resolve({code:res.statusCode,body,redirect:res.headers.location}));
                });
                req.on('error',reject); req.end();
            });
        }
        const event='/dev/meeting/event';
        assert.equal((await call(event,'kamooni.org','a')).code,404);
        assert.equal((await call(event,'circles:3000','a','invalid')).code,404);
        const identity=await call('/dev/meeting/identity','circles:3000','a');
        assert.equal(identity.code,200);
        assert.deepEqual(JSON.parse(identity.body),{guest:true});
        const page=await call('/meet/'+'a'.repeat(24),'kamooni.org');
        assert.equal(page.code,200);
        assert.ok(!page.body.includes(process.env.KAMOONI_MEETING_BRIDGE));
        assert.ok(!page.body.includes('Synthetic event'));
        console.log('Private handlers and event shell OK');
        for (const [letter,status,allowed] of [['a',200,true],['b',404],['c',404],['d',200,false],['e',200,true],['f',404]]) {
            const result=await call(event,'circles:3000',letter);
            assert.equal(result.code,status,'unexpected status '+letter+': '+result.code);
            if (status===200) assert.equal(JSON.parse(result.body).allowed,allowed,'access '+letter);
        }
        console.log('Public, private, cancelled, login-required, overtime and external event policies OK');
        // Next may already have sent the layout when redirect() resolves. In that case
        // the redirect travels in the streamed document instead of an HTTP header.
        const entry=await call('/meet/new','kamooni.org');
        const target='/login?redirectTo=%2Fmeet%2Fnew';
        const redirect=entry.code===307 && entry.redirect===target;
        const refresh=entry.body.match(/<meta[^>]*id="__next-page-redirect"[^>]*>/i)?.[0];
        const streamed=entry.code===200 && (
            refresh?.includes('content="1;url='+target+'"') ||
            entry.body.includes('NEXT_REDIRECT;replace;'+target+';307;')
        );
        assert.ok(redirect || streamed,'missing planning login redirect, status '+entry.code);
        console.log('Planning redirect returns to /meet/new after login');
    `));
} finally {
    for (const id of containers.reverse()) docker("rm", "-f", id);
    docker("network", "rm", network);
}
