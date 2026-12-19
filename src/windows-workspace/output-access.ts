import {createHash} from 'node:crypto';
import {devOwner} from './dev-protocol.js';
import type {WorkspaceQueue} from './queue.js';

// An NTFS rename can retain the private DACL of a Python staging directory.
// Re-enable inheritance only for new media with that exact DACL, and only
// under the same four trusted principals as the dedicated workspace root.
// No caller-supplied paths, program names or command text enter this job.
const marker='# InkFishWorkspace output inheritance v1';
const restore=String.raw`$ErrorActionPreference='Stop'
$since=[DateTimeOffset]::FromUnixTimeMilliseconds(__SINCE__).UtcDateTime
$until=[DateTimeOffset]::FromUnixTimeMilliseconds(__UNTIL__).UtcDateTime
$id=[Security.Principal.WindowsIdentity]::GetCurrent()
$root=Get-Item -LiteralPath .
if($root.Name -ne 'InkFishWorkspace' -or $id.Name.Split('\')[-1] -ne 'InkFishWorker' -or $root.LinkType){throw 'Unexpected workspace'}
$sid=[Security.Principal.SecurityIdentifier]
$me=$id.User.Value
$base=@($me,'S-1-5-18','S-1-5-32-544')
function Rules($acl){$acl.GetAccessRules($true,$true,$sid)}
function Matches($rules,$ids){
 if($rules.Count -ne $ids.Count -or (Compare-Object $ids @($rules.IdentityReference.Value))){return $false}
 foreach($r in $rules){
  if($r.AccessControlType -ne 'Allow' -or $r.FileSystemRights -ne 'FullControl'){return $false}
 }
 return $true
}
$top=@(Rules (Get-Acl -LiteralPath $root.FullName))
$users=@($top.IdentityReference.Value | Where-Object {$_ -notin $base})
if($users.Count -ne 1 -or !$users[0].StartsWith($id.User.AccountDomainSid.Value+'-') -or $users[0].Split('-')[-1] -notmatch '^[1-9][0-9]{3,}$' -or !(Matches $top ($base+$users))){throw 'Unexpected workspace permissions'}
$tools=[Environment]::SystemDirectory
$stack=[Collections.Generic.Stack[IO.DirectoryInfo]]::new()
$stack.Push($root)
$skip=[IO.FileAttributes]'Hidden,System,ReparsePoint'
$fixed=0
$failed=0
while($stack.Count){
 $dir=$stack.Pop()
 foreach($f in $dir.EnumerateFileSystemInfos()){
  if($f.Name -match '^\.|^(dev|secrets?|credentials?|node_modules|venv|__pycache__)$' -or ($f.Attributes -band $skip)){continue}
  if($f -is [IO.DirectoryInfo]){$stack.Push($f);continue}
  if($f.LastWriteTimeUtc -lt $since -and $f.CreationTimeUtc -lt $since){continue}
  if($f.LastWriteTimeUtc -gt $until -or $f.CreationTimeUtc -gt $until){continue}
  if($f.Extension -notmatch '^\.(mp4|m4v|mov|webm|mkv|avi|mp3|m4a|wav|flac|ogg|png|jpe?g|gif|webp|blend|glb|gltf|fbx)$' -and
    $f.FullName -notlike ($root.FullName+'\singing\outputs\*\manifest.json')){continue}
  try{
   if((Get-Item -LiteralPath $f.FullName -Force).LinkType){continue}
   $a=Get-Acl -LiteralPath $f.FullName
   if(!$a.AreAccessRulesProtected -or $a.GetOwner($sid).Value -ne $me){continue}
   if(!(Matches @(Rules $a) @('S-1-3-4','S-1-5-18','S-1-5-32-544'))){continue}
   $parent=Get-Acl -LiteralPath $dir.FullName
   $rules=@(Rules $parent)
   if($parent.AreAccessRulesProtected -or !(Matches $rules ($base+$users))){continue}
   if(@($rules|Where-Object {!$_.IsInherited -or $_.InheritanceFlags -ne 3 -or $_.PropagationFlags -ne 0}).Count){continue}
   $i=[Diagnostics.ProcessStartInfo]::new([IO.Path]::Combine($tools,'icacls.exe'))
   $i.UseShellExecute=$false
   $i.ArgumentList.Add($f.FullName)
   $i.ArgumentList.Add('/inheritance:e')
   $i.ArgumentList.Add('/Q')
   $i.ArgumentList.Add('/L')
   $p=[Diagnostics.Process]::Start($i)
   $p.WaitForExit()
   if($p.ExitCode -ne 0){throw 'Failed to enable inheritance'}
   $p.Dispose()
   $after=Get-Acl -LiteralPath $f.FullName
   if($after.AreAccessRulesProtected -or !(Rules $after | Where-Object {$_.IsInherited -and $_.IdentityReference.Value -eq $users[0] -and $_.FileSystemRights -eq 'FullControl'})){throw 'No inherited desktop rule'}
   $fixed++
  }catch{$failed++}
 }
}
"Workspace inheritance restored=$fixed errors=$failed"
if($failed){exit 1}`;

type Receipt=ReturnType<WorkspaceQueue['complete']>;
export function queueOutputAccess(queue:WorkspaceQueue,receipt:Receipt){
 const {args,result,jobId,createdAt,finishedAt}=receipt;
 if(!['dev.exec','dev.gpu_run','sing.generate','video_edit.render'].includes(receipt.function))return;
 if(args.program==='pwsh'&&Array.isArray(args.args)&&String(args.args[3]).startsWith(marker)){
  if(!result.ok||result.exitCode!==0)console.warn('Windows output access check failed',jobId);
  return;
 }
 if(!result.ok||result.cancelled||result.timedOut||result.exitCode!==undefined&&result.exitCode!==0)return;
 const start=Date.parse(createdAt),end=Date.parse(finishedAt);
 if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||end<start)return;
 const script=marker+'\n'+restore.replace('__SINCE__',String(start-2000)).replace('__UNTIL__',String(end+2000));
 const key=createHash('sha256').update(marker+jobId).digest('hex');
 return queue.submit(devOwner,key,'dev.exec',{
  program:'pwsh',args:['-NoProfile','-NonInteractive','-Command',script],timeoutSec:60,
 });
}
