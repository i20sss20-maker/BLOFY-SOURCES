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
static void setup(SRTSOCKET s,const std::string& key){
 opt(s,SRTO_TRANSTYPE,SRTT_LIVE);
 opt(s,SRTO_LATENCY,120);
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
