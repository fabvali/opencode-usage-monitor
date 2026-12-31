import sqlite3,os,json,sys,datetime
p=os.path.expanduser('~/.local/share/opencode/opencode.db').replace('\\','/')
c=sqlite3.connect('file:'+p+'?mode=ro',uri=True)
projects=[{'id':i,'name':n or ('Ohne Projekt' if w=='/' else w.replace('\\','/').rstrip('/').split('/')[-1]),'path':w} for i,n,w in c.execute('select id,name,worktree from project')]
sessions=[]; bad=0; stored={}
for r in c.execute('select id,project_id,parent_id,title,time_created,time_updated,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write from session_v2'):
    sessions.append(dict(id=r[0],project=r[1],parent=r[2],title=r[3] or 'Ohne Titel',created=r[4],updated=r[5],rounds=0)); stored[r[0]]=list(r[6:])
by={s['id']:s for s in sessions}
for sid,n in c.execute("select session_id,count(*) from session_message where type='user' group by session_id"): by[sid]['rounds']=n
agg={}; sums={}
for sid,t,d in c.execute("select session_id,time_created,data from session_message where type='assistant'"):
    d=json.loads(d); k=d.get('tokens') or {}; m=d.get('model') or {}; ca=k.get('cache') or {}
    v=[k.get('input',0),k.get('output',0),k.get('reasoning',0),ca.get('read',0),ca.get('write',0)]
    key=(sid,datetime.datetime.fromtimestamp(t/1000).strftime('%Y-%m-%d'),m.get('providerID','?'),m.get('id','?'))
    a=agg.setdefault(key,[0]*7)
    for i in range(5): a[i]+=v[i]
    a[5]+=d.get('cost') or 0; a[6]+=1
    q=sums.setdefault(sid,[0]*5)
    for i in range(5): q[i]+=v[i]
for sid,v in stored.items():
    if sums.get(sid,[0]*5)!=v: bad+=1; print('DIFF',sid[-6:],'session',v,'messages',sums.get(sid))
rows=[list(k)+v for k,v in agg.items()]
# Tokens, die OpenCode dem Thread anrechnet, aber keiner Antwort (Titel, Zusammenfassungen)
for sid,v in stored.items():
    rest=[max(0,a-b) for a,b in zip(v,sums.get(sid,[0]*5))]
    if sum(rest):
        first=next((r for r in rows if r[0]==sid),None)
        day=datetime.datetime.fromtimestamp(by[sid]['created']/1000).strftime('%Y-%m-%d')
        rows.append([sid,day,first[2] if first else '?','Titel und Zusammenfassungen']+rest+[0,0])
out=dict(projects=projects,sessions=sessions,rows=rows,now=int(datetime.datetime.now().timestamp()*1000))
open(sys.argv[1],'w',encoding='utf-8').write('window.DATA='+json.dumps(out,ensure_ascii=False).replace('<','\\u003c')+';')
print('sessions',len(sessions),'rows',len(rows),'mismatch',bad)

