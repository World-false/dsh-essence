import fs from 'node:fs'
import path from 'node:path'
function walk(dir, depth=0){
 if(depth>4)return
 for(const e of fs.readdirSync(dir,{withFileTypes:true})){
  const f=path.join(dir,e.name); console.log(' '.repeat(depth*2)+e.name+(e.isDirectory()?'/':''));
  if(e.isDirectory()&&depth<4)walk(f,depth+1)
 }
}
walk(process.argv[2])