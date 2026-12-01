// Local-only SRT live-mode transport proof. No provider data or real keys.
#include <srt/srt.h>
#include <arpa/inet.h>
#include <array>
#include <chrono>
#include <cstring>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>
#include <future>
#include <atomic>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>
static void check(bool ok,const char* why){if(!ok)throw std::runtime_error(why);}
struct Socket{
 SRTSOCKET fd;
 explicit Socket(SRTSOCKET x=srt_create_socket()):fd(x){check(fd!=SRT_INVALID_SOCK,"socket");}
 ~Socket(){srt_close(fd);}
 Socket(const Socket&)=delete;
 Socket& operator=(const Socket&)=delete;
};
template<class T> void opt(SRTSOCKET s,SRT_SOCKOPT k,T v){
 check(srt_setsockflag(s,k,&v,sizeof(v))==0,"socket option");
}
static void setup(SRTSOCKET s,const std::string& key,int latency=120){
 opt(s,SRTO_TRANSTYPE,SRTT_LIVE);
 opt(s,SRTO_LATENCY,latency);
 opt(s,SRTO_PAYLOADSIZE,1316);
 opt(s,SRTO_PBKEYLEN,32);
 opt(s,SRTO_ENFORCEDENCRYPTION,true);
 opt(s,SRTO_RCVTIMEO,3000);
 opt(s,SRTO_SNDTIMEO,3000);
 opt(s,SRTO_CONNTIMEO,1500);
 check(srt_setsockflag(s,SRTO_PASSPHRASE,key.data(),static_cast<int>(key.size()))==0,"passphrase");
}
static sockaddr_in address(){sockaddr_in a{};a.sin_family=AF_INET;a.sin_addr.s_addr=htonl(INADDR_LOOPBACK);return a;}
static sockaddr_in listenOn(Socket& listener){
 auto a=address();
 check(srt_bind(listener.fd,reinterpret_cast<sockaddr*>(&a),sizeof(a))==0,"bind");
 check(srt_listen(listener.fd,1)==0,"listen");
 int len=sizeof(a);
 check(srt_getsockname(listener.fd,reinterpret_cast<sockaddr*>(&a),&len)==0,"getsockname");
 return a;
}
// A deterministic loopback UDP intermediary, never an Internet-facing proxy.
// Drop one original data datagram; forward control packets unmodified. Hold
// another original datagram until the next data datagram, testing reordering.
// The same socket carries both directions so SRT sees one stable peer.
class Impairment {
 int fd=-1;
 sockaddr_in target{},bound{};
 std::atomic<bool> running{true},failed{false};
 std::thread worker;
 std::atomic<int> drops{0},reorders{0};
 void forward(const char* b,int n,const sockaddr_in& dest){
  if(sendto(fd,b,n,0,reinterpret_cast<const sockaddr*>(&dest),sizeof(dest))!=n)failed=true;
 }
 void loop(){
  sockaddr_in caller{};
  bool known=false;
  int data=0;
  std::vector<char> held;
  while(running){
   pollfd p{fd,POLLIN,0};
   int ready=poll(&p,1,10);
   if(ready<0){failed=true;break;}
   if(!ready)continue;
   std::array<char,2048> b{};
   sockaddr_in from{};socklen_t len=sizeof(from);
   auto n=recvfrom(fd,b.data(),b.size(),0,reinterpret_cast<sockaddr*>(&from),&len);
   if(n<=0){failed=true;break;}
   if(from.sin_port==target.sin_port&&from.sin_addr.s_addr==target.sin_addr.s_addr){
    if(known)forward(b.data(),n,caller);
    continue;
   }
   if(!known){caller=from;known=true;}
   if(from.sin_port!=caller.sin_port||from.sin_addr.s_addr!=caller.sin_addr.s_addr)continue;
   // SRT data packets have high bit zero; control messages have it set.
   if(n>=16&&(static_cast<unsigned char>(b[0])&0x80)==0){
    ++data;
    if(data==12){++drops;continue;}
    if(data==30){held.assign(b.begin(),b.begin()+n);continue;}
    if(!held.empty()){
     forward(b.data(),n,target);forward(held.data(),held.size(),target);
     held.clear();++reorders;continue;
    }
   }
   forward(b.data(),n,target);
  }
 }
 public:
 explicit Impairment(sockaddr_in to):target(to){
  fd=socket(AF_INET,SOCK_DGRAM,0);
  check(fd>=0,"impairment socket");
  bound=address();socklen_t len=sizeof(bound);
  if(bind(fd,reinterpret_cast<sockaddr*>(&bound),sizeof(bound))!=0||
     getsockname(fd,reinterpret_cast<sockaddr*>(&bound),&len)!=0){
   close(fd);throw std::runtime_error("impairment bind");
  }
  worker=std::thread([this]{loop();});
 }
 ~Impairment(){running=false;if(worker.joinable())worker.join();close(fd);}
 sockaddr_in endpoint()const{return bound;}
 int dropped()const{return drops.load();}
 int reordered()const{return reorders.load();}
 bool ok()const{return !failed.load();}
};
static void impairedCase(const std::string& key){
 Socket listener;setup(listener.fd,key,400);
 auto dest=listenOn(listener);
 Impairment proxy(dest);
 auto a=proxy.endpoint();
 Socket caller;setup(caller.fd,key,400);
 check(srt_connect(caller.fd,reinterpret_cast<sockaddr*>(&a),sizeof(a))==0,"impaired connect");
 Socket receiver(srt_accept(listener.fd,nullptr,nullptr));
 constexpr int count=200,size=1316;
 std::vector<std::array<char,size>> messages(count);
 for(int n=0;n<count;n++)for(int i=0;i<size;i++)
  messages[n][i]=static_cast<char>(i%188==0?0x47:(n+i)%251);
 auto received=std::async(std::launch::async,[&]{
  std::array<char,size> b{};
  for(int i=0;i<count;i++){
   check(srt_recvmsg(receiver.fd,b.data(),size)==size,"impaired receive");
   check(b==messages[i],"impaired byte mismatch");
  }
 });
 for(const auto& message:messages){
  check(srt_sendmsg(caller.fd,message.data(),size,-1,1)==size,"impaired send");
  std::this_thread::sleep_for(std::chrono::milliseconds(3));
 }
 received.get();
 check(proxy.ok()&&proxy.dropped()==1&&proxy.reordered()==1,"impairment not applied");
 SRT_TRACEBSTATS stats{};
 check(srt_bstats(caller.fd,&stats,0)==0,"sender stats");
 check(stats.pktRetransTotal>0,"no retransmission evidence");
 std::cout<<"{\"case\":\"srt-loss-reorder\",\"messages\":200,\"bytes\":263200,\"injectedDrops\":"
 <<proxy.dropped()<<",\"reorderedPairs\":"<<proxy.reordered()
 <<",\"retransmissions\":"<<stats.pktRetransTotal<<",\"byteIdentical\":true}"<<std::endl;
}
int main(){
 if(srt_startup()!=0)return 1;
 int rc=0;
 try{
  const std::string key="synthetic-loopback-only-v63-key";
  {
   Socket listener;setup(listener.fd,key);
   auto a=listenOn(listener);
   Socket caller;setup(caller.fd,key);
   check(srt_connect(caller.fd,reinterpret_cast<sockaddr*>(&a),sizeof(a))==0,"connect");
   Socket receiver(srt_accept(listener.fd,nullptr,nullptr));
   constexpr int count=160,size=1316;
   std::vector<std::array<char,size>> messages(count);
   for(int n=0;n<count;n++)for(int i=0;i<size;i++)
    messages[n][i]=static_cast<char>(i%188==0?0x47:(n+i)%251);
   auto received=std::async(std::launch::async,[&]{
    std::array<char,size> b{};
    for(int i=0;i<count;i++){
     int n=srt_recvmsg(receiver.fd,b.data(),size);
     check(n==size,"receive length");
     check(b==messages[i],"transport byte mismatch");
    }
   });
   for(const auto& message:messages){
    check(srt_sendmsg(caller.fd,message.data(),size,-1,1)==size,"send");
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
   }
   received.get();
   std::cout<<"{\"case\":\"encrypted-srt-loopback\",\"messages\":160,\"bytes\":210560,\"byteIdentical\":true}"<<std::endl;
  }
  impairedCase(key);
  {
   Socket listener;setup(listener.fd,key);
   auto a=listenOn(listener);
   Socket wrong;setup(wrong.fd,"synthetic-wrong-passphrase");
   check(srt_connect(wrong.fd,reinterpret_cast<sockaddr*>(&a),sizeof(a))!=0,"wrong key accepted");
   std::cout<<"{\"case\":\"wrong-passphrase\",\"rejected\":true}"<<std::endl;
  }
 }catch(const std::exception& e){std::cerr<<e.what()<<std::endl;rc=1;}
 srt_cleanup();return rc;
}
