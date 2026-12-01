// Native pipe-to-SRT bridge; never accepts provider URLs or keys in argv.
// Explicit IPv4 bind/peer supplied only by trusted operator configuration.
#include <srt/srt.h>
#include <arpa/inet.h>
#include <unistd.h>
#include <array>
#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <stdexcept>
#include <string>
#include <iostream>
static void require(bool ok){if(!ok)throw std::runtime_error("srt_bridge_failed");}
struct Socket{
 SRTSOCKET fd;
 explicit Socket(SRTSOCKET x=srt_create_socket()):fd(x){require(fd!=SRT_INVALID_SOCK);}
 ~Socket(){srt_close(fd);}
 Socket(const Socket&)=delete;Socket& operator=(const Socket&)=delete;
};
template<class T>void opt(SRTSOCKET s,SRT_SOCKOPT k,T v){require(srt_setsockflag(s,k,&v,sizeof(v))==0);}
static void writeAll(int fd,const char* b,size_t len){
 while(len){auto n=write(fd,b,len);if(n<0&&errno==EINTR)continue;require(n>0);b+=n;len-=n;}
}
static size_t readFull(int fd,char* b,size_t len){
 size_t total=0;while(total<len){auto n=read(fd,b+total,len-total);
  if(n<0&&errno==EINTR)continue;require(n>=0);if(n==0)break;total+=n;
 }return total;
}
static void setup(SRTSOCKET s,const std::array<char,43>& key,int latency){
 opt(s,SRTO_TRANSTYPE,SRTT_LIVE);opt(s,SRTO_LATENCY,latency);
 opt(s,SRTO_PAYLOADSIZE,1316);opt(s,SRTO_PBKEYLEN,32);
 opt(s,SRTO_ENFORCEDENCRYPTION,true);opt(s,SRTO_RCVTIMEO,3000);
 opt(s,SRTO_SNDTIMEO,3000);opt(s,SRTO_CONNTIMEO,1500);
 require(srt_setsockflag(s,SRTO_PASSPHRASE,key.data(),key.size())==0);
}
int main(int argc,char** argv){
 if(argc!=6||srt_startup()!=0)return 1;
 int rc=0;
 try{
  std::string mode=argv[1];require(mode=="send"||mode=="receive");
  int port=std::stoi(argv[2]),latency=std::stoi(argv[3]);
  require(port>=0&&port<=65535&&(mode=="send"||port>0)&&latency>=120&&latency<=2000);
  std::array<char,43> key{};
  require(readFull(3,key.data(),key.size())==key.size());close(3);
  sockaddr_in a{},remote{};a.sin_family=remote.sin_family=AF_INET;
  require(inet_pton(AF_INET,argv[4],&a.sin_addr)==1&&inet_pton(AF_INET,argv[5],&remote.sin_addr)==1);
  require(a.sin_addr.s_addr!=0&&remote.sin_addr.s_addr!=0);
  a.sin_port=htons(mode=="send"?port:0);remote.sin_port=htons(port);
  Socket socket;setup(socket.fd,key,latency);
  volatile char* wipe=key.data();for(size_t i=0;i<key.size();i++)wipe[i]=0;
  if(mode=="send"){
   require(srt_bind(socket.fd,reinterpret_cast<sockaddr*>(&a),sizeof(a))==0);
   require(srt_listen(socket.fd,1)==0);
   int len=sizeof(a);require(srt_getsockname(socket.fd,reinterpret_cast<sockaddr*>(&a),&len)==0);
   std::string bound="bound:"+std::to_string(ntohs(a.sin_port))+"\n";
   writeAll(4,bound.data(),bound.size());
   sockaddr_in actual{};int actualLen=sizeof(actual);
   Socket peer(srt_accept(socket.fd,reinterpret_cast<sockaddr*>(&actual),&actualLen));
   require(actual.sin_family==AF_INET&&actual.sin_addr.s_addr==remote.sin_addr.s_addr);
   writeAll(4,"ready\n",6);close(4);
   std::array<char,1316> b{};
   for(;;){
    size_t n=readFull(0,b.data(),b.size());if(!n)break;
    require(n%188==0);
    require(srt_sendmsg(peer.fd,b.data(),n,-1,1)==static_cast<int>(n));
   }
  }else{
   require(srt_bind(socket.fd,reinterpret_cast<sockaddr*>(&a),sizeof(a))==0);
   require(srt_connect(socket.fd,reinterpret_cast<sockaddr*>(&remote),sizeof(remote))==0);
   writeAll(4,"ready\n",6);close(4);
   std::array<char,1316> b{};
   for(;;){int n=srt_recvmsg(socket.fd,b.data(),b.size());require(n>0&&n%188==0);writeAll(1,b.data(),n);}
  }
 }catch(...){std::cerr<<"srt_bridge_failed\n";rc=1;}
 srt_cleanup();return rc;
}
